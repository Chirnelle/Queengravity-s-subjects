import type { ClassifiedErrorType, FaultLayer } from './types';
export interface FaultClassificationContext {
    code?: string;
    status?: number;
    message?: string;
    aborted?: boolean;
    verifyFailed?: boolean;
    repeatedCallLoop?: boolean;
    maxTurnsReached?: boolean;
    toolSchemaErrors?: number;
}
export interface ClassifiedFaultResult {
    faultLayer: FaultLayer;
    errorType: ClassifiedErrorType;
    errorFingerprint: string;
}
export declare function buildErrorFingerprint(errorType: ClassifiedErrorType, message: string): string;
export declare function classifyRunFault(error: unknown, ctx?: FaultClassificationContext): ClassifiedFaultResult;
//# sourceMappingURL=faultTaxonomy.d.ts.map