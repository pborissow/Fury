import { describe, it, expect } from 'vitest';
import { isCliTooOldForModel } from '../../lib/cliModelSupport';

describe('isCliTooOldForModel', () => {
  it('matches the CLI version-gate rejection (captured verbatim)', () => {
    const msg =
      "Claude Code 2.1.281 does not support this model; version 2.1.290 or newer is required. " +
      "Run 'claude update', or update the Claude desktop app, then try again.";
    expect(isCliTooOldForModel(new Error(msg))).toBe(true);
    expect(isCliTooOldForModel(msg)).toBe(true);
  });

  it('does not match an ordinary bad-model rejection', () => {
    expect(isCliTooOldForModel(new Error('Unknown model: claude-nope-9'))).toBe(false);
    expect(isCliTooOldForModel(undefined)).toBe(false);
  });
});
