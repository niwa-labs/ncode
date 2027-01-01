import { describe, expect, it } from 'vitest';

import { formatContextWindow } from '../../src/application/context-window.js';

describe('formatContextWindow', () => {
  it.each([
    [512, '512'],
    [32_768, '32K'],
    [131_072, '128K'],
    [200_000, '200K'],
    [202_752, '198K'],
    [262_144, '256K'],
    [262_143, '262K'],
    [400_000, '400K'],
    [512_000, '512K'],
    [999_999, '1M'],
    [1_000_000, '1M'],
    [1_047_576, '1M'],
    [1_048_576, '1M'],
    [1_500_000, '1.5M'],
    [2_097_152, '2M'],
  ])('shows %i as %s', (value, label) => {
    expect(formatContextWindow(value)).toBe(label);
  });
});
