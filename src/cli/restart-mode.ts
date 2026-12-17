import {
  readAlivePid,
  readPid,
  readRuntimePort,
  sameRuntimePortState,
  type RuntimePortState,
} from "../config";
import { findLiveProxy } from "../server/proxy-liveness";

export interface RestartModeClassification {
  runtime: RuntimePortState | null;
  previousPid: number | null;
  proxyOnly: boolean;
  stable: boolean;
}

interface RestartModeIo {
  readRuntimeFn?: typeof readRuntimePort;
  readPidFn?: typeof readPid;
  findLiveProxyFn?: typeof findLiveProxy;
}

export async function classifyRestartMode(
  io: RestartModeIo = {},
): Promise<RestartModeClassification> {
  const readRuntime = io.readRuntimeFn ?? readRuntimePort;
  const readPidFileProcess = io.readPidFn ?? readPid;
  const findLive = io.findLiveProxyFn ?? findLiveProxy;
  const probeLive = (record: RuntimePortState) => {
    const pidSnapshot = readAlivePid();
    return findLive({
      readPidFn: () => pidSnapshot,
      readRuntimeFn: (expectedPid) =>
        expectedPid === undefined || record.pid === expectedPid ? record : null,
    });
  };
  let runtime = readRuntime();
  let live = runtime?.proxyOnly === true ? await probeLive(runtime) : null;
  const probedRuntime = readRuntime();
  if (!sameRuntimePortState(runtime, probedRuntime)) {
    runtime = probedRuntime;
    live = runtime?.proxyOnly === true ? await probeLive(runtime) : null;
    if (!sameRuntimePortState(runtime, readRuntime())) {
      return {
        runtime,
        previousPid: runtime?.pid ?? null,
        proxyOnly: false,
        stable: false,
      };
    }
  }
  const pidFilePid = readPidFileProcess();
  return {
    runtime,
    previousPid: runtime?.pid ?? live?.pid ?? pidFilePid,
    proxyOnly:
      runtime?.proxyOnly === true &&
      (live?.source === "runtime" || pidFilePid === runtime.pid),
    stable: true,
  };
}
