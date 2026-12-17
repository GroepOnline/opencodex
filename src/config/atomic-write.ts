import {
  chmodSync,
  renameSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { recordOwnedConfigPath } from "../lib/config-ownership";
import {
  hardenSecretPath,
  hardenSecretPathAsync,
} from "../lib/windows-secret-acl";
import { getConfigDir } from "./paths";

let _atomicSeq = 0;

export function nextAtomicSeq(): number {
  return ++_atomicSeq;
}

interface AtomicRenameIO {
  platform: NodeJS.Platform;
  rename: (source: string, destination: string) => void;
  sleep: (milliseconds: number) => void;
}

export function renameAtomicFile(
  source: string,
  destination: string,
  io: AtomicRenameIO = {
    platform: process.platform,
    rename: renameSync,
    sleep: Bun.sleepSync,
  },
): void {
  for (let attempt = 0; ; attempt += 1) {
    try {
      io.rename(source, destination);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const transientWindowsError =
        io.platform === "win32" &&
        (code === "EBUSY" || code === "EPERM" || code === "EACCES");
      if (!transientWindowsError || attempt >= 2) throw error;
      io.sleep(25 * (attempt + 1));
    }
  }
}

/**
 * Write a file atomically (temp + rename) so concurrent writers — e.g. `ocx stop` and the
 * proxy's own shutdown handler both restoring Codex — can never leave a half-written file.
 */
export interface AtomicWriteIO {
  write: (path: string, content: string) => void;
  harden: (path: string) => void;
  rename: (source: string, destination: string) => void;
  truncate: (path: string) => void;
  unlink: (path: string) => void;
}

export class AtomicWriteResidualTempError extends Error {
  constructor(
    readonly tempPath: string,
    readonly hardened = true,
    options?: ErrorOptions,
  ) {
    super(
      `Atomic config write left a ${hardened ? "hardened " : ""}zero-byte temporary file`,
      options,
    );
    this.name = "AtomicWriteResidualTempError";
  }
}

export class AtomicWriteSecretResidualError extends Error {
  constructor(
    readonly tempPath: string,
    options?: ErrorOptions,
  ) {
    super(
      "Atomic config write could not scrub or remove a secret-bearing temporary file",
      options,
    );
    this.name = "AtomicWriteSecretResidualError";
  }
}

export function isMissingPathError(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

export function atomicWriteFile(
  path: string,
  content: string,
  io: AtomicWriteIO = {
    write: (target, value) =>
      writeFileSync(target, value, { encoding: "utf-8", mode: 0o600 }),
    harden: (target) => {
      try {
        chmodSync(target, 0o600);
      } catch {
        /* platform may ignore chmod */
      }
      if (process.platform === "win32")
        hardenSecretPath(target, { required: true });
    },
    rename: renameAtomicFile,
    truncate: (target) => truncateSync(target, 0),
    unlink: unlinkSync,
  },
): void {
  recordOwnedConfigPath(getConfigDir(), path);
  const tmp = `${path}.ocx.${process.pid}.${nextAtomicSeq()}.tmp`;
  let hardened = false;
  try {
    io.write(tmp, content);
    io.harden(tmp);
    hardened = true;
    io.rename(tmp, path);
  } catch (cause) {
    let scrubbed = false;
    try {
      io.truncate(tmp);
      scrubbed = true;
    } catch (error) {
      if (isMissingPathError(error)) scrubbed = true;
      else {
        try {
          io.write(tmp, "");
          scrubbed = true;
        } catch {
          /* removal may still succeed */
        }
      }
    }
    let removed = false;
    try {
      io.unlink(tmp);
      removed = true;
    } catch (error) {
      if (isMissingPathError(error)) removed = true;
      else {
        try {
          io.unlink(tmp);
          removed = true;
        } catch (retryError) {
          if (isMissingPathError(retryError)) removed = true;
        }
      }
    }
    if (!removed && !scrubbed)
      throw new AtomicWriteSecretResidualError(tmp, { cause });
    if (!removed && !hardened) {
      try {
        io.harden(tmp);
        hardened = true;
      } catch {
        /* zero-byte residual is reported honestly */
      }
    }
    if (!removed)
      throw new AtomicWriteResidualTempError(tmp, hardened, { cause });
    throw cause;
  }
}

/**
 * atomicWriteFile I/O for non-secret executables such as the Codex launcher shim on PATH. The
 * temp sibling gets the requested mode before the rename publishes it, so the destination is only
 * ever the old launcher or the complete new one. Windows keeps the inherited directory ACL (no
 * secret hardening) and relies on renameAtomicFile for replace-existing plus transient lock retries.
 */
export function executableAtomicWriteIO(mode = 0o755): AtomicWriteIO {
  return {
    write: (target, value) =>
      writeFileSync(target, value, { encoding: "utf-8", mode, flag: "wx" }),
    harden: (target) => {
      if (process.platform !== "win32") chmodSync(target, mode);
    },
    rename: renameAtomicFile,
    // Launcher bytes are not secret: nothing to scrub before the temp sibling is unlinked.
    truncate: () => undefined,
    unlink: unlinkSync,
  };
}

/** Async atomic-write I/O: harden may await icacls without blocking the event loop (#612). */
export interface AtomicWriteAsyncIO {
  write: (path: string, content: string) => void | Promise<void>;
  harden: (path: string) => void | Promise<void>;
  rename: (source: string, destination: string) => void | Promise<void>;
  truncate: (path: string) => void | Promise<void>;
  unlink: (path: string) => void | Promise<void>;
}

async function renameAtomicFileAsync(
  source: string,
  destination: string,
): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameSync(source, destination);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const transientWindowsError =
        process.platform === "win32" &&
        (code === "EBUSY" || code === "EPERM" || code === "EACCES");
      if (!transientWindowsError || attempt >= 2) throw error;
      await Bun.sleep(25 * (attempt + 1));
    }
  }
}

/**
 * Async atomic write (#612): same temp+harden+rename and residual-temp policy as
 * atomicWriteFile, but Windows ACL harden yields the event loop. Timeout memo is keyed
 * by the final destination path (not the unique temp, not the parent directory).
 */
export async function atomicWriteFileAsync(
  path: string,
  content: string,
  io?: AtomicWriteAsyncIO,
): Promise<void> {
  const effective: AtomicWriteAsyncIO = io ?? {
    write: (target, value) =>
      writeFileSync(target, value, { encoding: "utf-8", mode: 0o600 }),
    harden: async (target) => {
      try {
        chmodSync(target, 0o600);
      } catch {
        /* platform may ignore chmod */
      }
      if (process.platform === "win32") {
        await hardenSecretPathAsync(target, {
          required: true,
          timeoutMemoKey: path,
        });
      }
    },
    rename: renameAtomicFileAsync,
    truncate: (target) => truncateSync(target, 0),
    unlink: unlinkSync,
  };
  const tmp = `${path}.ocx.${process.pid}.${nextAtomicSeq()}.tmp`;
  let hardened = false;
  try {
    await effective.write(tmp, content);
    await effective.harden(tmp);
    hardened = true;
    await effective.rename(tmp, path);
  } catch (cause) {
    let scrubbed = false;
    try {
      await effective.truncate(tmp);
      scrubbed = true;
    } catch (error) {
      if (isMissingPathError(error)) scrubbed = true;
      else {
        try {
          await effective.write(tmp, "");
          scrubbed = true;
        } catch {
          /* removal may still succeed */
        }
      }
    }
    let removed = false;
    try {
      await effective.unlink(tmp);
      removed = true;
    } catch (error) {
      if (isMissingPathError(error)) removed = true;
      else {
        try {
          await effective.unlink(tmp);
          removed = true;
        } catch (retryError) {
          if (isMissingPathError(retryError)) removed = true;
        }
      }
    }
    if (!removed && !scrubbed)
      throw new AtomicWriteSecretResidualError(tmp, { cause });
    if (!removed && !hardened) {
      try {
        await effective.harden(tmp);
        hardened = true;
      } catch {
        /* zero-byte residual is reported honestly */
      }
    }
    if (!removed)
      throw new AtomicWriteResidualTempError(tmp, hardened, { cause });
    throw cause;
  }
}
