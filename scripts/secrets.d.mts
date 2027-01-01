export const CLOUD_SECRETS: string[];
export const OPTIONAL_CLOUD_SECRETS: string[];
export const WITHOUT_OPTIONAL: Record<string, string>;
export function missingSecrets(output: string, required?: readonly string[]): string[];
