import path from "path";
import { Client } from "ssh2";
import EventEmitter from "events";
import fs from "fs";
import { logger } from "../utils/logger.js";
import { Mongodb, MongoDbTypes, IS_NO_DB } from "../database/db.js";
import stripAnsi from "strip-ansi";
import {
    getBasenameFromUrl,
    getUnzipCommandFromUrl,
    inlineBashCommands,
} from "../utils/common.js";
import { NodeService } from "./node-service.js";
import { LeaderService } from "./leader-service.js";

namespace Utils {
    export function getBobConfigOverrideObject(peers: string[]) {
        let overrideConfig: { [key: string]: any } = {};
        if (
            peers.length == 1 &&
            peers[0]?.toLowerCase().startsWith("bm:127.0.0.1")
        ) {
            overrideConfig["request-cycle-ms"] = 200;
            overrideConfig["future-offset"] = 16;
            overrideConfig["tx_tick_to_live"] = 100000;
            overrideConfig["max-thread"] = 16;

            return overrideConfig;
        }

        return overrideConfig;
    }
}

export namespace SSHService {
    export const LITE_SCREEN_NAME = "qubic";
    export const BOB_SCREEN_NAME = "bob";
    // Values tracked against core-bob docker/bob.json (v1.5.19).
    // Keys stay kebab-case on purpose: bob <= v1.5.3 reads them literally (no normalization),
    // bob >= v1.5.6 lowercases and maps "-" to "_". Unknown keys are ignored by every version.
    export const DEFAULT_BOB_CONFIG = {
        // Format: bob:ip:port or BM:ip:port:0-0-0-0 where 0-0-0-0 is the passcode
        "p2p-node": [],
        // >= v1.5.17: hybrid mode, pinned peers stay, free slots rotate from /random-peers
        "allow-peer-discovery": true,
        // >= v1.5.19: rotate out discovered peers that fail log requests
        autoban: true,
        "request-cycle-ms": 100,
        "request-logging-cycle-ms": 100,
        "future-offset": 10,
        "log-level": "info",
        "keydb-url": "tcp://127.0.0.1:6379",
        "run-server": true,
        "server-port": 21842,
        "rpc-port": 40420,
        "arbitrator-identity":
            "AFZPUAIYVPNUYGJRQVLUKOPPVLHAZQTGLYAAUUNBXFTVTAMSBKQBLEIEPCVJ",
        "tick-storage-mode": "kvrocks",
        "kvrocks-url": "tcp://127.0.0.1:6666",
        "tx-storage-mode": "kvrocks",
        tx_tick_to_live: 1000,
        // 0 = hardware_concurrency
        "max-thread": 0,
        "spam-qu-threshold": 0,
    };

    let sshPortCache: { [key: string]: number } = {};

    let _isExecutingCommandsMap: {
        [key: string]: boolean;
    } = {};

    export let cleanUpSSHMap: {
        [key: string]: () => void;
    } = {};

    const Scripts = {
        GeneralSetupPath: path.resolve(
            process.cwd(),
            "src",
            "scripts",
            "general-setup.sh"
        ),

        getLiteNodeSetupScripts({
            binaryUrl,
            epochFile,
            peers,
            isRestart = false,
            mainAuxStatus,
            ids,
            loggingPasscode,
            operatorId,
            customParameter,
        }: {
            binaryUrl: string;
            epochFile: string;
            peers: string[];
            isRestart?: boolean;
            mainAuxStatus?: number;
            ids?: string[];
            loggingPasscode?: string;
            operatorId?: string;
            customParameter?: string | undefined;
        }) {
            const FINAL_START_COMMAND = `screen -dmS ${LITE_SCREEN_NAME} bash -lc "./$CURRENT_BINARY -s 32 --peers $CURRENT_PEERS $SEEDS_ARG --node-mode $MAIN_AUX_STATUS --reader-passcode $LOGGING_PASSCODE --operator $OPERATOR_ID $CUSTOM_PARAMETER || exec bash"`;
            // If isRestart is true, skip setup steps and just start the node with existing configs
            if (isRestart) {
                return [
                    `cd ~`,
                    `cd qlite`,
                    // When a customParameter is supplied to a restart, overwrite
                    // the on-disk file first so the node comes back up with the
                    // new value immediately (apply-now). When undefined, the
                    // existing file is left untouched (plain restart).
                    ...(customParameter !== undefined
                        ? [
                              `echo "${customParameter}" > custom_parameter.txt`,
                          ]
                        : []),
                    `CURRENT_PEERS=$(cat peers.txt)`,
                    `CURRENT_BINARY=$(cat binary_name.txt)`,
                    `IDS=$(cat ids.txt)`,
                    `MAIN_AUX_STATUS=$(cat main_aux_status.txt)`,
                    `LOGGING_PASSCODE=$(cat logging_passcode.txt)`,
                    `OPERATOR_ID=$(cat operator_id.txt)`,
                    `CUSTOM_PARAMETER=$(cat custom_parameter.txt 2>/dev/null || echo "")`,
                    `SEEDS_ARG="\${IDS:+--seeds $IDS}"`,
                    FINAL_START_COMMAND,
                ];
            }

            let peersString = peers.join(",");
            let binaryName = getBasenameFromUrl(binaryUrl);
            let idsInString = ids && ids.length > 0 ? ids.join(",") : "";
            return [
                `date`,
                `cd ~`,
                `rm -rf qlite`,
                `mkdir -p qlite`,
                `cd qlite`,
                `wget ${binaryUrl}`,
                `chmod +x ./${binaryName}`,
                `wget ${epochFile}`,
                getUnzipCommandFromUrl(epochFile),
                // Save peers and binary name for future restarts
                `echo "${peersString}" > peers.txt`,
                `echo "${binaryName}" > binary_name.txt`,
                `echo "${idsInString}" > ids.txt`,
                `echo "${mainAuxStatus || 0}" > main_aux_status.txt`,
                `echo "${loggingPasscode}" > logging_passcode.txt`,
                `echo "${operatorId}" > operator_id.txt`,
                `echo "${customParameter || ""}" > custom_parameter.txt`,
                `OPERATOR_ID=$(cat operator_id.txt)`,
                `LOGGING_PASSCODE=$(cat logging_passcode.txt)`,
                `CURRENT_PEERS=$(cat peers.txt)`,
                `CURRENT_BINARY=$(cat binary_name.txt)`,
                `IDS=$(cat ids.txt)`,
                `MAIN_AUX_STATUS=$(cat main_aux_status.txt)`,
                `CUSTOM_PARAMETER=$(cat custom_parameter.txt 2>/dev/null || echo "")`,
                `SEEDS_ARG="\${IDS:+--seeds $IDS}"`,
                FINAL_START_COMMAND,
            ];
        },

        getBobNodeSetupScripts({
            binaryUrl,
            epochFile,
            peers,
            isRestart = false,
            systemRamInGB,
            ramMode,
            bobConfig,
            keydbConfig,
            kvrocksConfig,
            keepOldConfig,
        }: {
            binaryUrl: string;
            epochFile: string;
            peers: string[];
            isRestart?: boolean;
            systemRamInGB: number;
            ramMode?: string;
            bobConfig?: object;
            keydbConfig?: string[];
            kvrocksConfig?: string[];
            keepOldConfig?: boolean;
        }) {
            const FINAL_START_COMMAND = `screen -dmS ${BOB_SCREEN_NAME} bash -lc "./$CURRENT_BINARY bob_config.json || exec bash"`;
            const totalRamNeededInSystem = {
                liteNode: 40,
                bobNode: 8,
                system: 2,
            };
            let totalRamNeededForKeydbInGB =
                systemRamInGB -
                totalRamNeededInSystem.liteNode -
                totalRamNeededInSystem.bobNode -
                totalRamNeededInSystem.system;

            if (totalRamNeededForKeydbInGB < 12) {
                totalRamNeededForKeydbInGB = 12; // Minimum 12GB for keydb
            }
            // If isRestart is true, skip setup steps and just start the node with existing configs
            let binaryName = getBasenameFromUrl(binaryUrl);
            if (isRestart) {
                return [
                    `cd ~`,
                    `cd qbob`,
                    `CURRENT_BINARY=$(cat binary_name.txt)`,
                    FINAL_START_COMMAND,
                ];
            }

            let currentBobConfig = {
                ...DEFAULT_BOB_CONFIG,
                "p2p-node": peers.map((p) => p.trim()),
                ...Utils.getBobConfigOverrideObject(peers),
                ...(bobConfig || {}),
            };

            let targetGbForKeyDb =
                parseInt(ramMode || "16GB") - totalRamNeededInSystem.bobNode;
            if (isNaN(targetGbForKeyDb) || targetGbForKeyDb < 4) {
                targetGbForKeyDb = 4;
            }

            return [
                `date`,
                `cd ~`,
                keepOldConfig
                    ? `find ./qbob -mindepth 1 ! -name 'bob_config.json' -exec rm -rf {} +`
                    : `rm -rf ./qbob/*`,
                `rm -rf /data/flash/db/*`,
                `mkdir -p /data/flash/db`,
                `rm -rf /kvrocksDB/*`,
                `mkdir -p /kvrocksDB/`,
                `mkdir -p qbob`,
                `cd qbob`,
                `wget ${binaryUrl}`,
                `chmod +x ./${binaryName}`,
                epochFile && `wget ${epochFile}`,
                epochFile && getUnzipCommandFromUrl(epochFile),
                // Write default config to config.json
                keepOldConfig
                    ? `echo "Keeping existing bob_config.json"`
                    : `echo '${JSON.stringify(
                          currentBobConfig
                      )}' > bob_config.json`,
                // Beautify the config file using jq
                `jq . bob_config.json > temp_config.json && mv temp_config.json bob_config.json`,
                `echo "${binaryName}" > binary_name.txt`,
                `echo "${targetGbForKeyDb}" > /etc/keydb_ram.txt`,
                `CURRENT_BINARY=$(cat binary_name.txt)`,
                // Copy original config file and append custom keydb and kvrocks config
                `cp /etc/keydb.conf /etc/keydb-runtime.conf && echo -e "\n\n" >> /etc/keydb-runtime.conf`,
                `cp /etc/kvrocks.conf /etc/kvrocks-runtime.conf && echo -e "\n\n" >> /etc/kvrocks-runtime.conf`,
                `echo "${(keydbConfig || []).join(
                    "\n"
                )}" >> /etc/keydb-runtime.conf`,
                `echo "${(kvrocksConfig || []).join(
                    "\n"
                )}" >> /etc/kvrocks-runtime.conf`,
                `screen -dmS keydb bash -lc "keydb-server /etc/keydb-runtime.conf || exec bash"`,
                `screen -dmS kvrocks bash -lc "kvrocks -c /etc/kvrocks-runtime.conf || exec bash"`,
                `until [[ "$(keydb-cli ping 2>/dev/null)" == "PONG" ]]; do { echo "Waiting for keydb..."; sleep 1; }; done`,
                `until [[ "$(keydb-cli -h 127.0.0.1 -p 6666 ping 2>/dev/null)" == "PONG" ]]; do { echo "Waiting for kvrocks..."; sleep 1; }; done`,
                FINAL_START_COMMAND,
            ];
        },

        getShutdownCommands(
            type: MongoDbTypes.ServiceType,
            { killDb = false }: { killDb?: boolean } = {}
        ) {
            if (type === MongoDbTypes.ServiceType.LiteNode) {
                return [
                    `for s in $(screen -ls | awk '/${LITE_SCREEN_NAME}/ {print $1}'); do screen -S "$s" -X quit; done`,
                    `[ -d ~/qlite ] && [ -f ~/qlite/binary_name.txt ] && cd ~ && cd qlite && LITE_BINARY_NAME=$(cat binary_name.txt) && while pgrep -x $LITE_BINARY_NAME >/dev/null; do { echo "Waiting for litenode to be shutdown..."; sleep 1; }; done`,
                    `echo "Debug: LITE_BINARY_NAME=$LITE_BINARY_NAME"`,
                ];
            } else if (type === MongoDbTypes.ServiceType.BobNode) {
                let killDbCommands = [
                    `while pgrep -x keydb-server >/dev/null; do { echo "Waiting for keydb to be shutdown..."; sleep 1; pkill -2 keydb-server || true; }; done`,
                    `while pgrep -x kvrocks >/dev/null; do { echo "Waiting for kvrocks to be shutdown..."; sleep 1; pkill -2 kvrocks || true; }; done`,
                    `for s in $(screen -ls | awk '/keydb/ {print $1}'); do screen -S "$s" -X quit || true; done`,
                    `for s in $(screen -ls | awk '/kvrocks/ {print $1}'); do screen -S "$s" -X quit || true; done`,
                ];
                return [
                    `[ -d ~/qbob ] && [ -f ~/qbob/binary_name.txt ] && cd ~ && cd qbob && BOB_BINARY_NAME=$(cat binary_name.txt) && while pgrep -x $BOB_BINARY_NAME >/dev/null; do { echo "Waiting for bobnode to be shutdown..."; sleep 1; pkill -2 $BOB_BINARY_NAME || true; }; done`,
                    `for s in $(screen -ls | awk '/${BOB_SCREEN_NAME}/ {print $1}'); do screen -S "$s" -X quit || true; done`,
                    ...(killDb ? killDbCommands : []),
                    `echo "Debug: BOB_BINARY_NAME=$BOB_BINARY_NAME"`,
                ];
            } else {
                return [];
            }
        },

        getRestartCommands(
            type: MongoDbTypes.ServiceType,
            {
                systemRamInGB,
                customParameter,
            }: {
                systemRamInGB: number;
                customParameter?: string | undefined;
            }
        ) {
            if (type === MongoDbTypes.ServiceType.LiteNode) {
                let startCommands = this.getLiteNodeSetupScripts({
                    binaryUrl: "",
                    epochFile: "",
                    peers: [],
                    isRestart: true,
                    customParameter,
                });
                return [
                    this.getShutdownCommands(type).join("; "),
                    ...startCommands,
                ];
            } else if (type === MongoDbTypes.ServiceType.BobNode) {
                let startCommands = this.getBobNodeSetupScripts({
                    binaryUrl: "",
                    epochFile: "",
                    peers: [],
                    isRestart: true,
                    systemRamInGB: systemRamInGB,
                });
                return [
                    this.getShutdownCommands(type).join("; "),
                    ...startCommands,
                ];
            } else {
                return [];
            }
        },
    };

    const SetupFilesPath = {
        kvrocksConfig: path.resolve(
            process.cwd(),
            "src",
            "scripts",
            "bob",
            "kvrocks.conf"
        ),
        keydbConfig: path.resolve(
            process.cwd(),
            "src",
            "scripts",
            "bob",
            "keydb.conf"
        ),
    };

    const systemInfoCommands = {
        cpu: `grep -m 1 "model name" /proc/cpuinfo | awk -F': ' '{print $2}'`,
        os: `grep '^PRETTY_NAME=' /etc/os-release | cut -d= -f2 | tr -d '"'`,
        ram: `free -h | grep Mem | awk '{print $2}'`,
    };

    export async function _getServerSSHPort(host: string) {
        let port = 22;
        if (sshPortCache[host]) {
            port = sshPortCache[host];
        } else {
            const currentServer = await Mongodb.getServersCollection().findOne({
                server: host,
            });
            if (currentServer) {
                port = currentServer.sshPort || port;
            }
            sshPortCache[host] = port;
            logger.info(`Fetched SSH port for ${host} from database: ${port}`);
        }
        return port;
    }

    export function _clearSSHPortCache(host: string) {
        delete sshPortCache[host];
    }

    // Drop the whole SSH-port cache. Called periodically on every instance so a
    // port edit handled by another instance can't leave us SSHing a stale port.
    export function _clearAllSSHPortCache() {
        sshPortCache = {};
    }

    export async function _accquireExecutionLock(host: string) {
        while (
            _isExecutingCommandsMap[host] ||
            Object.keys(_isExecutingCommandsMap).filter(
                (h) => _isExecutingCommandsMap[h]
            ).length > 10
        ) {
            // Wait if there is an ongoing execution for the same host and username
            await new Promise((resolve) => setTimeout(resolve, 100));
        }
        _isExecutingCommandsMap[host] = true;
    }

    export async function _releaseExecutionLock(host: string) {
        _isExecutingCommandsMap[host] = false;
    }

    // ---- Distributed per-host SSH lock (multi-instance) ----
    // Serializes mutating SSH to a host across ALL instances (the per-process
    // _isExecutingCommandsMap can't span processes). TTL on `expiresAt` reaps a
    // crashed holder's lock. See docs/CLUSTERING.md.
    const HOST_LOCK_LEASE_MS = 6 * 60 * 1000; // > longest mutating op (~3 min)
    const HOST_LOCK_SPIN_MS = 250;
    const HOST_LOCK_MAX_WAIT_MS = 6 * 60 * 1000;

    export async function _acquireHostLock(host: string) {
        const owner = LeaderService.getInstanceId();
        const deadline = Date.now() + HOST_LOCK_MAX_WAIT_MS;
        while (true) {
            const now = Date.now();
            try {
                // Matches only if the lock is absent (→ insert) or expired
                // (→ takeover). A live lock held by another instance matches
                // nothing → upsert tries to insert a duplicate _id → E11000 →
                // wait and retry.
                const r = await Mongodb.getSshLocksCollection().findOneAndUpdate(
                    { _id: host, expiresAt: { $lt: new Date(now) } },
                    {
                        $set: {
                            instanceId: owner,
                            acquiredAt: now,
                            expiresAt: new Date(now + HOST_LOCK_LEASE_MS),
                        },
                    },
                    { upsert: true, returnDocument: "after" }
                );
                if (r?.instanceId === owner) return;
            } catch (err: any) {
                if (err?.code !== 11000) {
                    logger.error(
                        `SSH host lock error for ${host}: ${err.message}`
                    );
                }
                // 11000 => held by another live instance; fall through to wait.
            }
            if (Date.now() > deadline) {
                logger.warn(
                    `⏱️ SSH host lock wait timed out for ${host}; proceeding without it (fail-open).`
                );
                return;
            }
            await new Promise((res) => setTimeout(res, HOST_LOCK_SPIN_MS));
        }
    }

    export async function _releaseHostLock(host: string) {
        try {
            await Mongodb.getSshLocksCollection().deleteOne({
                _id: host,
                instanceId: LeaderService.getInstanceId(),
            });
        } catch (err: any) {
            logger.error(
                `Failed to release SSH host lock for ${host}: ${err.message}`
            );
        }
    }

    export function getSetupCommands() {
        try {
            let fullStringCommand: string;
            fullStringCommand = fs.readFileSync(
                Scripts.GeneralSetupPath,
                "utf-8"
            );
            return fullStringCommand
                .split("\n")
                .filter((line) => line.trim() !== "");
        } catch (error) {
            return [];
        }
    }

    export async function setupNode(
        host: string,
        username: string,
        password: string,
        sshPrivateKey: string
    ) {
        const commands = getSetupCommands();
        if (commands.length === 0) {
            return {
                stdouts: {},
                stderrs: {},
                isSuccess: false,
                cpu: "",
                os: "",
                ram: "",
                duration: 0,
            };
        }
        // NOTE: Using isNonInteractive to avoid issues with apt freeze the stdin
        let result = await executeCommands(
            host,
            username,
            password,
            [inlineBashCommands(commands)],
            1000 * 60 * 3, // 3 mins
            {
                sshPrivateKey: sshPrivateKey,
                isNonInteractive: true,
            }
        );

        for (const file of Object.values(SetupFilesPath)) {
            try {
                let transferFileResult = await transferFile(
                    host,
                    username,
                    password,
                    file,
                    `/etc/${path.basename(file)}`,
                    sshPrivateKey
                );

                if (!transferFileResult.isSuccess) {
                    return {
                        stdouts: result.stdouts,
                        stderrs: {
                            ...result.stderrs,
                            transfer: transferFileResult.errorMessage || "",
                        },
                        isSuccess: false,
                        cpu: "",
                        os: "",
                        ram: "",
                        duration: result.duration,
                    };
                }
            } catch (error) {
                return {
                    stdouts: result.stdouts,
                    stderrs: {
                        ...result.stderrs,
                        transfer: (error as Error).message,
                    },
                    isSuccess: false,
                    cpu: "",
                    os: "",
                    ram: "",
                    duration: result.duration,
                };
            }
        }

        // To be able to map the outputs correctly, execute system info commands separately aka (isNonInteractive: true)
        let sysInfo = await executeCommands(
            host,
            username,
            password,
            Object.values(systemInfoCommands),
            1000 * 60 * 3, // 3 mins
            {
                sshPrivateKey: sshPrivateKey,
                isNonInteractive: true,
            }
        );

        return {
            stdouts: result.stdouts,
            stderrs: result.stderrs,
            isSuccess: result.isSuccess,
            cpu:
                sysInfo.stdouts[systemInfoCommands.cpu]?.replaceAll("\n", "") ||
                "",
            os:
                sysInfo.stdouts[systemInfoCommands.os]?.replaceAll("\n", "") ||
                "",
            ram:
                sysInfo.stdouts[systemInfoCommands.ram]?.replaceAll("\n", "") ||
                "",
            duration: result.duration + sysInfo.duration,
            errorCategory: result.errorCategory,
            errorMessage: result.errorMessage,
        };
    }

    export async function shutdownNode(
        host: string,
        username: string,
        password: string,
        sshPrivateKey: string,
        type: MongoDbTypes.ServiceType
    ) {
        let commands: string[] = [];
        commands.push(Scripts.getShutdownCommands(type).join("; "));

        let result = await executeCommands(
            host,
            username,
            password,
            commands,
            60 * 1000, // 1 min
            {
                isNonInteractive: true,
                sshPrivateKey: sshPrivateKey,
            }
        );
        return {
            stdouts: result.stdouts,
            stderrs: result.stderrs,
            isSuccess: result.isSuccess,
            duration: result.duration,
            errorCategory: result.errorCategory,
            errorMessage: result.errorMessage,
        };
    }

    // Write the lite node's custom_parameter.txt on disk without restarting.
    // The new value sits in ~/qlite/custom_parameter.txt and is picked up on
    // the next restart/redeploy. Fails (isSuccess=false) if the node has not
    // been deployed yet (no qlite dir).
    export async function writeLiteNodeCustomParameter(
        host: string,
        username: string,
        password: string,
        sshPrivateKey: string,
        customParameter: string
    ) {
        let commands = [
            `cd ~/qlite && echo "${customParameter}" > custom_parameter.txt`,
        ];
        let result = await executeCommands(
            host,
            username,
            password,
            commands,
            60 * 1000, // 1 min
            {
                isNonInteractive: true,
                sshPrivateKey: sshPrivateKey,
            }
        );
        return {
            stdouts: result.stdouts,
            stderrs: result.stderrs,
            isSuccess: result.isSuccess,
            duration: result.duration,
            errorCategory: result.errorCategory,
            errorMessage: result.errorMessage,
        };
    }

    export async function restartNode(
        host: string,
        username: string,
        password: string,
        sshPrivateKey: string,
        type: MongoDbTypes.ServiceType,
        {
            systemRamInGB,
            customParameter,
        }: { systemRamInGB: number; customParameter?: string | undefined }
    ) {
        let commands: string[] = [];
        for (const cmd of Scripts.getRestartCommands(type, {
            systemRamInGB,
            customParameter,
        })) {
            if (cmd && cmd?.trim() !== "") commands.push(cmd);
        }
        logger.info(`Restart commands for ${host}@${username}: ${commands}`);
        let result = await executeCommands(
            host,
            username,
            password,
            commands,
            60 * 1000, // 1 min
            {
                isNonInteractive: false,
                sshPrivateKey: sshPrivateKey,
            }
        );
        return {
            stdouts: result.stdouts,
            stderrs: result.stderrs,
            isSuccess: result.isSuccess,
            duration: result.duration,
            errorCategory: result.errorCategory,
            errorMessage: result.errorMessage,
        };
    }

    export async function deployNode(
        host: string,
        username: string,
        password: string,
        sshPrivateKey: string,
        type: MongoDbTypes.ServiceType,
        {
            binaryUrl,
            epochFile,
            peers,
            systemRamInGB,
            mainAuxStatus,
            ids,
            ramMode,
            bobConfig,
            loggingPasscode,
            operatorId,
            keydbConfig,
            kvrocksConfig,
            keepOldConfig,
            customParameter,
        }: {
            binaryUrl: string;
            epochFile: string;
            peers: string[];
            systemRamInGB: number;
            mainAuxStatus: number;
            ids: string[];
            ramMode: string;
            bobConfig: object;
            loggingPasscode: string;
            operatorId: string;
            keydbConfig: string[];
            kvrocksConfig: string[];
            keepOldConfig: boolean;
            customParameter?: string;
        }
    ) {
        const returnFailedObject: {
            stdouts: { [key: string]: string };
            stderrs: { [key: string]: string };
            isSuccess: boolean;
            duration: number;
            errorCategory?: SSHErrorCategory;
            errorMessage?: string;
        } = {
            stdouts: {},
            stderrs: {},
            isSuccess: false,
            duration: 0,
            errorCategory: "unknown",
            errorMessage:
                "Deployment failed before SSH execution completed (see backend logs).",
        };

        try {
            const commands = [];
            commands.push(
                ...Scripts.getShutdownCommands(type, { killDb: true })
            );

            if (type === MongoDbTypes.ServiceType.LiteNode) {
                commands.push(
                    ...Scripts.getLiteNodeSetupScripts({
                        binaryUrl,
                        epochFile,
                        peers,
                        mainAuxStatus,
                        ids,
                        loggingPasscode,
                        operatorId,
                        customParameter: customParameter ?? "",
                    })
                );
            } else if (type === MongoDbTypes.ServiceType.BobNode) {
                commands.push(
                    ...Scripts.getBobNodeSetupScripts({
                        binaryUrl,
                        epochFile,
                        peers,
                        systemRamInGB,
                        ramMode,
                        bobConfig,
                        keydbConfig,
                        kvrocksConfig,
                        keepOldConfig,
                    })
                );
            } else {
                return returnFailedObject;
            }

            let currentServer = await Mongodb.getServersCollection().findOne({
                server: host,
            });

            if (!currentServer) {
                return returnFailedObject;
            }

            // Atomic per-field write (dotted path) so a concurrent op on the
            // OTHER service (e.g. bob deploy while lite deploys, or a restart)
            // isn't clobbered back to its stale value. A full-object read-modify
            // -write off `currentServer.deployStatus` here would race the atomic
            // $mergeObjects writers and flip a mid-op sibling to "active"/"error"
            // while it's really still pending. Also stamp deployStatusAt so the
            // stuck-deploy watchdog covers deploys, not just restarts.
            const svcKey =
                type === MongoDbTypes.ServiceType.LiteNode
                    ? "liteNode"
                    : "bobNode";
            await Mongodb.getServersCollection().updateOne(
                {
                    server: host,
                },
                {
                    $set: {
                        [`deployStatus.${svcKey}`]: "setting_up",
                        [`deployStatusAt.${svcKey}`]: Date.now(),
                    },
                }
            );

            let result = await executeCommands(
                host,
                username,
                password,
                commands,
                1000 * 60 * 3, // 3 mins
                {
                    sshPrivateKey: sshPrivateKey,
                }
            );
            return {
                stdouts: result.stdouts,
                stderrs: result.stderrs,
                isSuccess: result.isSuccess,
                duration: result.duration,
                errorCategory: result.errorCategory,
                errorMessage: result.errorMessage,
            };
        } catch (error) {
            return {
                ...returnFailedObject,
                errorMessage: (error as Error).message,
            };
        }
    }

    export type SSHErrorCategory =
        | "connect_timeout"
        | "connect_refused"
        | "host_unreachable"
        | "auth_failed"
        | "command_timeout"
        | "command_failed"
        | "unknown";

    // Map a raw ssh2 / node socket error to a clear, operator-facing category
    // and message so the UI and logs can show *what* went wrong (refused vs.
    // auth vs. DNS vs. timeout) instead of an opaque "isSuccess: false".
    function _classifySSHConnectionError(error: Error): {
        category: SSHErrorCategory;
        message: string;
    } {
        const code = (error as any)?.code || (error as any)?.errno || "";
        const raw = error?.message || String(error);
        const lower = `${code} ${raw}`.toLowerCase();

        if (lower.includes("econnrefused"))
            return {
                category: "connect_refused",
                message: `Connection refused — nothing listening on the SSH port (${raw}).`,
            };
        if (
            lower.includes("ehostunreach") ||
            lower.includes("enetunreach") ||
            lower.includes("enotfound") ||
            lower.includes("eai_again") ||
            lower.includes("getaddrinfo")
        )
            return {
                category: "host_unreachable",
                message: `Host unreachable / DNS lookup failed (${raw}).`,
            };
        if (
            lower.includes("authentication") ||
            lower.includes("all configured authentication methods failed") ||
            lower.includes("permission denied")
        )
            return {
                category: "auth_failed",
                message: `SSH authentication failed — bad credentials or key (${raw}).`,
            };
        if (
            lower.includes("etimedout") ||
            lower.includes("timed out") ||
            lower.includes("handshake")
        )
            return {
                category: "connect_timeout",
                message: `SSH connection/handshake timed out (${raw}).`,
            };
        return { category: "unknown", message: raw };
    }

    function _logLoudSSHError(
        host: string,
        username: string,
        category: SSHErrorCategory,
        message: string,
        elapsedMs: number
    ) {
        logger.error(
            `⛔ SSH ${category.toUpperCase()} @ ${username}@${host} after ${Math.round(
                elapsedMs / 1000
            )}s: ${message}`
        );
    }

    /**
     * executeCommands connects to a remote server via SSH and executes an array of commands.
     * @param host
     * @param username
     * @param password
     * @param commands array of commands to execute
     * @param timeout in millis seconds, 0 means no timeout
     * @returns stdouts/stderrs per command, isSuccess, duration, and on
     *          failure a clear errorCategory + errorMessage.
     */
    export async function executeCommands(
        host: string,
        username: string,
        password: string,
        commands: string[],
        timeout: number = 0,
        extraData: {
            onData?: (data: string) => void;
            isNonInteractive?: boolean;
            sshPrivateKey?: string;
            // Passive = read-only, long-lived stream (e.g. log tailing). Skips
            // the distributed per-host lock so it can't block deploys/commands.
            passive?: boolean;
        } = {}
    ) {
        let stdouts: {
            // command: output;
            [key: string]: string;
        } = {};
        let stderrs: {
            // command: error output;
            [key: string]: string;
        } = {};
        let isSuccess = false;
        let errorCategory: SSHErrorCategory | undefined;
        let errorMessage: string | undefined;

        let port;
        try {
            port = await _getServerSSHPort(host);
        } catch (error) {
            errorCategory = "unknown";
            errorMessage = `Failed to get server SSH port from database: ${
                (error as Error).message
            }`;
            stderrs["shell"] = errorMessage;
            return {
                stdouts,
                stderrs,
                isSuccess,
                duration: 0,
                errorCategory,
                errorMessage,
            };
        }

        let liteNodeInfo = NodeService.getLiteNodeInfo(host);
        if (liteNodeInfo) {
            while (
                liteNodeInfo?.isSavingSnapshot &&
                Date.now() - liteNodeInfo.lastUpdated < 10 * 1000
            ) {
                await new Promise((resolve) => setTimeout(resolve, 1000));
                liteNodeInfo = NodeService.getLiteNodeInfo(host);
            }
        }

        // Distributed per-host lock first (cross-instance), then the per-process
        // lock. Passive log streams bypass the distributed lock.
        const useHostLock = !extraData.passive && !IS_NO_DB;
        if (useHostLock) await _acquireHostLock(host);

        await _accquireExecutionLock(host);
        let startTime = Date.now();

        commands.unshift("exec 2>&1"); // Redirect stderr to stdout
        commands.filter((cmd) => cmd && !cmd.trim().startsWith("#"));

        // Lifted to function scope so the timeout fires across BOTH the connect
        // and exec phases, and so the final catch can clear it.
        let isReady = false;
        let isFinallyDone = false;
        let overallTimeout: NodeJS.Timeout | undefined;
        const clearOverallTimeout = () => {
            if (overallTimeout) {
                clearTimeout(overallTimeout);
                overallTimeout = undefined;
            }
        };

        try {
            const emitter = new EventEmitter();
            const conn = new Client();
            logger.info(
                `Starting SSH command execution for ${host}@${username}...`
            );

            cleanUpSSHMap[host] = () => {
                try {
                    conn.end();
                } catch (error) {}
            };

            const handleOnData = (data: any, command?: string) => {
                const output = stripAnsi(data.toString());
                logger.info(`SSH Output: ${output}`);
                if (command) {
                    stdouts[command] = (stdouts[command] || "") + output;
                } else {
                    stdouts["shell"] = (stdouts["shell"] || "") + output;
                }

                if (extraData.onData) {
                    extraData.onData(output);
                }
            };

            const handleOnErrorData = (data: any, command?: string) => {
                const errorOutput = stripAnsi(data.toString());
                logger.error(`SSH Error Output: ${errorOutput}`);
                if (command) {
                    stderrs[command] = (stderrs[command] || "") + errorOutput;
                } else {
                    stderrs["shell"] = (stderrs["shell"] || "") + errorOutput;
                }
            };
            conn.on("ready", async () => {
                isReady = true;
                logger.info(
                    `SSH Connection ready for ${host}@${username}. Executing commands...`
                );
                if (!extraData.isNonInteractive) {
                    commands.unshift("set -e"); // Exit on error
                    commands.unshift("QDONE=qdone_signal");
                    commands.push(`echo "GETHERE@$QDONE"`);
                    const expectedDoneSignalStr = `GETHERE@qdone_signal`;
                    let isDoneSignalReceived = false;
                    conn.shell(
                        {
                            width: 640 * 3,
                            cols: 80 * 3,
                        },
                        (err, stream) => {
                            if (err) {
                                emitter.emit("error", err);
                                return;
                            }

                            stream
                                .on("close", () => {
                                    emitter.emit("done", {
                                        isDoneSignalReceived,
                                    });
                                })
                                .on("data", (data: any) => {
                                    // If the done signal is received, mark as done (no commands failed)
                                    if (
                                        data
                                            .toString()
                                            .includes(expectedDoneSignalStr)
                                    ) {
                                        isDoneSignalReceived = true;
                                    }
                                    handleOnData(data);
                                })
                                .stderr.on("data", (data) => {
                                    handleOnErrorData(data);
                                });

                            // Write commands to the shell
                            for (const command of commands) {
                                stream.write(command + "\n");
                            }
                            stream.end("exit\n");
                        }
                    );
                } else {
                    let totalExecuted = 0;
                    let isDoneSignalReceived = true;
                    for (const command of commands) {
                        try {
                            conn.exec(command, (err, stream) => {
                                if (err) {
                                    emitter.emit("error", err);
                                    return;
                                }
                                stream
                                    .on("close", (code: number) => {
                                        if (code !== 0) {
                                            isDoneSignalReceived = false;
                                        }
                                        totalExecuted += 1;
                                        if (totalExecuted === commands.length) {
                                            emitter.emit("done", {
                                                isDoneSignalReceived,
                                            });
                                        }
                                    })
                                    .on("data", (data: any) => {
                                        handleOnData(data, command);
                                    })
                                    .stderr.on("data", (data) => {
                                        handleOnErrorData(data, command);
                                    });
                            });
                        } catch (error) {
                            emitter.emit("error", error);
                            break;
                        }
                    }
                }
            }).on("error", (err) => {
                emitter.emit("error", err);
            });

            // Single timeout covering BOTH connect and exec. Fires loudly with
            // a category that distinguishes a stuck handshake (connect_timeout)
            // from a hung remote command (command_timeout). timeout==0 (e.g.
            // long-lived log streams) intentionally arms nothing.
            if (timeout > 0) {
                overallTimeout = setTimeout(() => {
                    if (isFinallyDone) return;
                    const phase: SSHErrorCategory = isReady
                        ? "command_timeout"
                        : "connect_timeout";
                    const msg = isReady
                        ? `Remote command did not finish within ${timeout}ms — aborted. The command is hung or the host is unresponsive.`
                        : `SSH connection/handshake did not complete within ${timeout}ms.`;
                    const err = new Error(msg);
                    (err as any).sshCategory = phase;
                    emitter.emit("error", err);
                }, timeout);
            }

            conn.connect({
                host: host,
                port: port,
                username: username,
                password: password,
                privateKey: (extraData?.sshPrivateKey || "").replace(
                    /\\n/g,
                    "\n"
                ),
                readyTimeout: 60_000,
            });

            await new Promise<void>((resolve) => {
                emitter.on("done", ({ isDoneSignalReceived }) => {
                    if (isFinallyDone) return;
                    clearOverallTimeout();
                    if (cleanUpSSHMap[host]) {
                        cleanUpSSHMap[host]();
                    }
                    isSuccess = isDoneSignalReceived;
                    isFinallyDone = true;

                    if (!isSuccess) {
                        errorCategory = "command_failed";
                        errorMessage =
                            "One or more remote commands exited non-zero (the run was aborted by `set -e`).";
                        stderrs["shell"] =
                            (stderrs["shell"] || "") +
                            `\n⛔ SSH COMMAND_FAILED @ ${username}@${host}: ${errorMessage}\n`;
                        _logLoudSSHError(
                            host,
                            username,
                            errorCategory,
                            errorMessage,
                            Date.now() - startTime
                        );
                    } else {
                        logger.info(
                            `SSH command execution for ${host}@${username} done.`
                        );
                    }
                    resolve();
                });

                emitter.on("error", (error) => {
                    if (isFinallyDone) return;
                    clearOverallTimeout();
                    if (cleanUpSSHMap[host]) {
                        cleanUpSSHMap[host]();
                    }
                    isSuccess = false;
                    isFinallyDone = true;

                    let category: SSHErrorCategory | undefined = (error as any)
                        ?.sshCategory;
                    let message: string;
                    if (category) {
                        message = error.message;
                    } else {
                        const classified = _classifySSHConnectionError(error);
                        category = classified.category;
                        message = classified.message;
                    }
                    errorCategory = category;
                    errorMessage = message;
                    stderrs["shell"] =
                        (stderrs["shell"] || "") +
                        `\n⛔ SSH ${category.toUpperCase()} @ ${username}@${host}: ${message}\n`;
                    _logLoudSSHError(
                        host,
                        username,
                        category,
                        message,
                        Date.now() - startTime
                    );
                    resolve();
                });
            });
        } catch (error) {
            clearOverallTimeout();
            const classified = _classifySSHConnectionError(error as Error);
            errorCategory = errorCategory || classified.category;
            errorMessage = errorMessage || classified.message;
            stderrs["shell"] =
                (stderrs["shell"] || "") +
                `\n⛔ SSH ${errorCategory.toUpperCase()} @ ${username}@${host}: ${errorMessage}\n`;
            _logLoudSSHError(
                host,
                username,
                errorCategory,
                errorMessage,
                Date.now() - startTime
            );
            isSuccess = false;
        }

        await _releaseExecutionLock(host);
        if (useHostLock) await _releaseHostLock(host);
        let endTime = Date.now();
        let durationInMillis = endTime - startTime;
        delete cleanUpSSHMap[host];
        return {
            stdouts,
            stderrs,
            isSuccess,
            duration: durationInMillis,
            errorCategory,
            errorMessage,
        };
    }

    export async function transferFile(
        host: string,
        username: string,
        password: string,
        localFilePath: string,
        remoteFilePath: string,
        sshPrivateKey: string
    ) {
        let port;
        try {
            port = await _getServerSSHPort(host);
        } catch (error) {
            return {
                isSuccess: false,
                errorMessage: `Failed to get server SSH port from database: ${
                    (error as Error).message
                }`,
            };
        }
        return new Promise<{ isSuccess: boolean; errorMessage?: string }>(
            (resolve) => {
                const conn = new Client();
                conn.on("ready", () => {
                    conn.sftp((err, sftp) => {
                        if (err) {
                            resolve({
                                isSuccess: false,
                                errorMessage: err.message,
                            });
                            return;
                        }
                        sftp.fastPut(localFilePath, remoteFilePath, (err) => {
                            if (err) {
                                resolve({
                                    isSuccess: false,
                                    errorMessage: err.message,
                                });
                            } else {
                                resolve({ isSuccess: true });
                            }
                            conn.end();
                        });
                    });
                })
                    .on("error", (err) => {
                        resolve({
                            isSuccess: false,
                            errorMessage: err.message,
                        });
                    })
                    .connect({
                        host: host,
                        port: port,
                        username: username,
                        password: password,
                        privateKey: sshPrivateKey.replace(/\\n/g, "\n"),
                    });
            }
        );
    }

    export async function startRequestExecuteCommandsProcessor() {
        // Currently, executeCommands is called directly in each API request handler.
        // If needed, implement a queue processor here to handle requests sequentially.
    }
}
