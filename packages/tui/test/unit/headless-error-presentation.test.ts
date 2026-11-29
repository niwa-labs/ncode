import { HardLinkUnsupportedError } from '@mavis/local-runtime-v2';
import { describe, expect, it } from 'vitest';

import { formatTuiExecFailure } from '../../src/headless/error-presentation.js';
import { TuiExecError } from '../../src/headless/exit-policy.js';

describe('formatTuiExecFailure', () => {
  it('presents HardLinkUnsupportedError directly without retryable connection guidance', () => {
    const cause = new HardLinkUnsupportedError('/mnt/exfat/data', Object.assign(new Error('not supported'), { code: 'ENOTSUP' }));
    const wrapped = new TuiExecError('runtime', cause.message, { cause });

    const formatted = formatTuiExecFailure(wrapped);

    expect(formatted).toBe(cause.message);
    expect(formatted).not.toContain('Retry after the connection recovers');
    expect(formatted).not.toContain('The run failed:');
  });

  it('finds HardLinkUnsupportedError nested deeper in the cause chain', () => {
    const rootCause = new HardLinkUnsupportedError('/mnt/fat32/data', Object.assign(new Error('unsupported'), { code: 'EOPNOTSUPP' }));
    const intermediate = new Error('startup failed', { cause: rootCause });
    const wrapped = new TuiExecError('internal', 'startup failed', { cause: intermediate });

    const formatted = formatTuiExecFailure(wrapped);

    expect(formatted).toBe(rootCause.message);
    expect(formatted).not.toContain('MCode encountered an internal error');
  });

  it('keeps retryable guidance for ordinary runtime errors even with cyclic causes', () => {
    const err = new TuiExecError('runtime', 'connection reset');
    Object.defineProperty(err, 'cause', { value: err, configurable: true });

    const formatted = formatTuiExecFailure(err);

    expect(formatted).toBe('The run failed: connection reset. Retry after the connection recovers.');
  });
});
