import { Buffer } from 'node:buffer';
import { readFile } from 'node:fs/promises';

import {
  imageDataRejectionReason,
  validateVideoData,
  type UserMessageInput,
} from '@mavis/agent-core/pi-turn-runner';
import {
  nativeMultimodalKindForMime,
  selectMultimodalAttachments,
  type MultimodalAttachmentCapabilities,
  type MultimodalAttachmentKind,
} from '@mavis/agent-tools';
import { encodeRequestImageDetails } from '@mavis/context-manager';

export type LocalMultimodalAttachmentCapabilities = MultimodalAttachmentCapabilities;

export interface LocalInlineMediaCandidate {
  readonly key: string;
  readonly id: string;
  readonly mime: string;
  readonly sizeBytes: number;
  readonly filePath: string;
  readonly data?: string;
}

interface PreparedInlineMediaCandidate extends LocalInlineMediaCandidate {
  readonly dimensionNote?: string;
  readonly rejectedReason?: string;
}

type MaterializedInlineMedia =
  | {
      readonly key: string;
      readonly attachment: NonNullable<UserMessageInput['attachments']>[number];
      readonly dimensionNote?: string;
      readonly rejectedReason?: undefined;
    }
  | {
      readonly key: string;
      readonly rejectedReason: string;
    };

const INLINE_IMAGE_PREP_BATCH_SIZE = 2;

/** Concrete local media IO kept outside the AgentHost orchestration core. */
export async function prepareLocalInlineMedia(
  candidates: readonly LocalInlineMediaCandidate[],
  capabilities: LocalMultimodalAttachmentCapabilities | undefined,
): Promise<{
  readonly attachments: NonNullable<UserMessageInput['attachments']>;
  readonly inlinedKeys: ReadonlySet<string>;
  readonly items: readonly {
    readonly key: string;
    readonly attachment: NonNullable<UserMessageInput['attachments']>[number];
  }[];
  readonly dimensionNotes: ReadonlyMap<string, string>;
  readonly rejectedReasons: ReadonlyMap<string, string>;
}> {
  const prepared = await prepareImageCandidates(candidates, capabilities);
  const selected = selectMultimodalAttachments(
    prepared.filter((candidate) => candidate.rejectedReason === undefined),
    capabilities,
  );
  const materialized = await Promise.all(
    selected.kept.map(({ candidate, kind, mime }) => materializeCandidate(candidate, kind, mime)),
  );
  const available = materialized.filter(
    (item): item is Extract<MaterializedInlineMedia, { attachment: unknown }> =>
      item !== undefined && item.rejectedReason === undefined,
  );
  const rejectedReasons = new Map<string, string>();
  for (const item of [...prepared, ...materialized]) {
    if (item?.rejectedReason !== undefined) {
      rejectedReasons.set(item.key, item.rejectedReason);
    }
  }
  return {
    attachments: available.map(({ attachment }) => attachment),
    items: available.map(({ key, attachment }) => ({ key, attachment })),
    inlinedKeys: new Set(available.map(({ key }) => key)),
    dimensionNotes: new Map(
      available.flatMap(({ key, dimensionNote }) =>
        dimensionNote ? ([[key, dimensionNote]] as const) : [],
      ),
    ),
    rejectedReasons,
  };
}

async function prepareImageCandidates(
  candidates: readonly LocalInlineMediaCandidate[],
  capabilities: LocalMultimodalAttachmentCapabilities | undefined,
): Promise<PreparedInlineMediaCandidate[]> {
  const results: PreparedInlineMediaCandidate[] = [];
  let pending: LocalInlineMediaCandidate[] = [];

  const flush = async () => {
    if (pending.length === 0) return;
    const batch = pending;
    pending = [];
    const processed = await Promise.all(
      batch.map((candidate) => prepareOneImageCandidate(candidate, capabilities)),
    );
    for (const item of processed) {
      if (item) results.push(item);
    }
  };

  for (const candidate of candidates) {
    if (!shouldPrepareInlineImage(candidate, capabilities)) {
      await flush();
      results.push(candidate);
      continue;
    }
    pending.push(candidate);
    if (pending.length >= INLINE_IMAGE_PREP_BATCH_SIZE) {
      await flush();
    }
  }
  await flush();
  return results;
}

function shouldPrepareInlineImage(
  candidate: LocalInlineMediaCandidate,
  capabilities: LocalMultimodalAttachmentCapabilities | undefined,
): boolean {
  return nativeMultimodalKindForMime(candidate.mime) === 'image' && capabilities?.support_image === true;
}

async function prepareOneImageCandidate(
  candidate: LocalInlineMediaCandidate,
  capabilities: LocalMultimodalAttachmentCapabilities | undefined,
): Promise<PreparedInlineMediaCandidate | undefined> {
  if (!shouldPrepareInlineImage(candidate, capabilities)) return candidate;
  const bytes = await readInlineMediaBytes(candidate);
  if (!bytes) return candidate;
  const sourceRejection = imageDataRejectionReason(bytes, candidate.mime);
  if (sourceRejection !== undefined) {
    return { ...candidate, rejectedReason: sourceRejection };
  }
  const encoded = await encodeInlineImageCandidate(candidate, bytes);
  if (!encoded) return undefined;
  const encodedRejection = imageDataRejectionReason(encoded.data, encoded.mime);
  return encodedRejection === undefined
    ? encoded
    : { ...encoded, rejectedReason: encodedRejection };
}

async function encodeInlineImageCandidate(
  candidate: LocalInlineMediaCandidate,
  bytes: Uint8Array,
): Promise<PreparedInlineMediaCandidate | undefined> {
  const encoded = await encodeRequestImageDetails(bytes, candidate.mime);
  if (encoded === 'undecodable') return undefined;
  if (encoded) {
    return {
      ...candidate,
      data: encoded.image.data,
      mime: encoded.image.mimeType,
      sizeBytes: Buffer.byteLength(encoded.image.data, 'base64'),
      ...(encoded.dimensionNote ? { dimensionNote: encoded.dimensionNote } : {}),
    };
  }
  return candidate.data
    ? candidate
    : {
        ...candidate,
        data: Buffer.from(bytes).toString('base64'),
        sizeBytes: bytes.length,
      };
}

async function materializeCandidate(
  candidate: PreparedInlineMediaCandidate,
  kind: MultimodalAttachmentKind,
  mime: string,
): Promise<MaterializedInlineMedia | undefined> {
  const data = candidate.data ?? (await readInlineMediaData(candidate));
  if (!data) return undefined;
  if (kind === 'video') {
    const rejected = validateVideoData(data);
    if (rejected) {
      return { key: candidate.key, rejectedReason: rejected.reason };
    }
  }
  return {
    key: candidate.key,
    attachment: { type: 'image' as const, data, mimeType: mime },
    ...(candidate.dimensionNote ? { dimensionNote: candidate.dimensionNote } : {}),
  };
}

async function readInlineMediaData(
  candidate: LocalInlineMediaCandidate,
): Promise<string | undefined> {
  const bytes = await readInlineMediaBytes(candidate);
  return bytes ? Buffer.from(bytes).toString('base64') : undefined;
}

async function readInlineMediaBytes(
  candidate: LocalInlineMediaCandidate,
): Promise<Uint8Array | undefined> {
  if (candidate.data) return Buffer.from(candidate.data, 'base64');
  try {
    return await readFile(candidate.filePath);
  } catch {
    return undefined;
  }
}
