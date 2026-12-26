import { MAX_ARTIFACT_BYTES, validateArtifactName } from "../domain/artifacts.js";
import { AppError } from "../domain/errors.js";
import { decodeBase64Payload } from "./base64-payload.js";

const MAX_ARTIFACT_MIB = MAX_ARTIFACT_BYTES / (1024 * 1024);

export interface ArtifactUploadInput {
  name: string;
  mimeType: string;
  data: string;
  bytes: Buffer;
}

/**
 * Parses and validates a base64 JSON artifact upload using the same wire format and
 * base64 rules as prompt attachments.
 */
export function parseArtifactUpload(raw: unknown): ArtifactUploadInput {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new AppError("invalid_artifact_upload", "Artifact upload must be a JSON object", 400);
  }
  const record = raw as Record<string, unknown>;
  if (
    typeof record.name !== "string"
    || typeof record.mimeType !== "string"
    || typeof record.data !== "string"
  ) {
    throw new AppError(
      "invalid_artifact_upload",
      "Artifact upload needs name, mimeType, and data strings",
      400,
    );
  }
  const name = validateArtifactName(record.name);
  const payload = decodeBase64Payload(record.data);
  if (!payload.ok) {
    if (payload.reason === "empty") {
      throw new AppError("invalid_artifact_upload", `Artifact "${name}" is empty`, 400);
    }
    throw new AppError("invalid_artifact_upload", `Artifact "${name}" is not valid base64`, 400);
  }
  if (payload.bytes.length > MAX_ARTIFACT_BYTES) {
    throw new AppError(
      "artifact_too_large",
      `Artifact "${name}" exceeds ${MAX_ARTIFACT_MIB} MiB`,
      413,
    );
  }
  return { name, mimeType: record.mimeType, data: payload.data, bytes: payload.bytes };
}
