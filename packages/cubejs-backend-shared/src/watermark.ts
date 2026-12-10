/**
 * `WATERMARK` renders as a query param holding this prefix and the `cube.group` path of the
 * refresh group. The query orchestrator replaces the param with the group's watermark before the
 * query runs.
 */
export const WATERMARK_PARAM_PREFIX = '__cube_watermark__:';

export const watermarkParam = (refreshGroupId: string): string => `${WATERMARK_PARAM_PREFIX}${refreshGroupId}`;

/**
 * The refresh group a `WATERMARK` param stands for, or `undefined` for any other value.
 */
export const watermarkParamGroup = (value: unknown): string | undefined => (
  typeof value === 'string' && value.startsWith(WATERMARK_PARAM_PREFIX)
    ? value.substring(WATERMARK_PARAM_PREFIX.length)
    : undefined
);
