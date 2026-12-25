import { describe, expect, it } from 'vitest';
import { classifyContractFailure } from '../hub/contractV1';
import { ApiAgentError } from '../hub/drivers/apiAgent';

describe('REQ-053 contractV1 upstream failure classification', () => {
  it('normalizes http status 404 into UPSTREAM_HTTP_404 api/network', () => {
    expect(classifyContractFailure(new ApiAgentError('http', 'HTTP 404', { status: 404 })))
      .toEqual({ code: 'UPSTREAM_HTTP_404', kind: 'api/network', terminal: false, retryable: true });
  });

  it('classifies CLI_FAILED as retryable api/network', () => {
    const failure = classifyContractFailure({ code: 'CLI_FAILED', message: 'CLI reported an error' });
    expect(failure.kind).toBe('api/network');
    expect(failure.retryable).toBe(true);
    expect(failure.terminal).toBe(false);
  });

  it('preserves terminal MAX_TURNS_EXCEEDED', () => {
    const failure = classifyContractFailure({ code: 'MAX_TURNS_EXCEEDED', message: 'Max turns (12) exceeded' });
    expect(failure).toEqual({ code: 'MAX_TURNS_EXCEEDED', kind: 'terminal', terminal: true, retryable: false });
  });

  it('does not treat non-upstream NOT_FOUND as api/network', () => {
    const failure = classifyContractFailure({ code: 'NOT_FOUND', message: 'route not found' });
    expect(failure.kind).not.toBe('api/network');
  });

  it('normalizes message-only HTTP 5xx and upstream_status details', () => {
    expect(classifyContractFailure({ message: 'Gateway returned HTTP 502' }))
      .toEqual({ code: 'UPSTREAM_HTTP_502', kind: 'api/network', terminal: false, retryable: true });
    expect(classifyContractFailure({ code: 'REMOTE', message: 'bad gateway', details: { upstream_status: 503 } }).kind)
      .toBe('api/network');
  });
});
