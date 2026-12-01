import { randomBytes } from "node:crypto";
import { access, open, realpath, stat, unlink } from "node:fs/promises";
import { constants } from "node:fs";
import { isAbsolute, resolve } from "node:path";

export interface ResolvedSessionStorageLocation {
  path: string;
  isDefault: boolean;
}

export function resolveSessionStorageLocation(
  configuredPath: string | undefined,
  defaultPath: string,
): ResolvedSessionStorageLocation {
  const value = configuredPath?.trim() ?? "";
  if (!value) {
    return { path: resolve(defaultPath), isDefault: true };
  }
  if (!isAbsolute(value)) {
    throw new Error("The session storage path must be an absolute local directory.");
  }
  return { path: resolve(value), isDefault: false };
}

export async function canonicalizeExistingStorageDirectory(
  directoryPath: string,
): Promise<string> {
  if (!isAbsolute(directoryPath)) {
    throw new Error("The session storage path must be absolute.");
  }
  const details = await stat(directoryPath);
  if (!details.isDirectory()) {
    throw new Error("The session storage path must be an existing local directory.");
  }
  const canonicalPath = await realpath(directoryPath);
  await access(canonicalPath, constants.R_OK | constants.W_OK | constants.X_OK);

  const probePath = resolve(canonicalPath, `.local-ai-write-test-${randomBytes(8).toString("hex")}`);
  const probe = await open(probePath, "wx", 0o600);
  try {
    await probe.close();
  } catch (error) {
    await unlink(probePath);
    throw error;
  }
  await unlink(probePath);
  return canonicalPath;
}
