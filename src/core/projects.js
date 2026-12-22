/**
 * Project configuration schema validation (v1, N516-ready).
 */

export const SUPPORTED_JOBS = [
  'coverLetter',
  'designDrawing',
  'checkCert',
  'iceCert',
  'monitoringReport',
  'monitoringLetter',
];

/**
 * Validate a project.json object and optionally verify that referenced files exist in a Set/Map.
 * Returns { valid: boolean, errors: string[] }.
 */
export function validateProjectConfig(config, availableFiles = null) {
  const errors = [];
  if (!config || typeof config !== 'object') {
    return { valid: false, errors: ['project.json must be a JSON object.'] };
  }
  if (config.schemaVersion !== 1) {
    errors.push(`Unsupported schemaVersion "${config.schemaVersion}" (expected 1).`);
  }
  if (!config.projectId || !/^[a-z0-9_-]+$/i.test(config.projectId)) {
    errors.push('projectId is required and must contain only letters, numbers, "-" or "_".');
  }
  if (!config.displayName || typeof config.displayName !== 'string') {
    errors.push('displayName is required.');
  }
  if (!Array.isArray(config.enabledJobs) || config.enabledJobs.length === 0) {
    errors.push('enabledJobs must be a non-empty array.');
  } else {
    for (const job of config.enabledJobs) {
      if (!SUPPORTED_JOBS.includes(job)) {
        errors.push(`Unknown job "${job}" in enabledJobs.`);
      }
    }
  }

  const hasFile = (relPath) => {
    if (!availableFiles) return true;
    if (availableFiles instanceof Set) return availableFiles.has(relPath);
    if (availableFiles instanceof Map) return availableFiles.has(relPath);
    return Boolean(availableFiles[relPath]);
  };

  if (config.enabledJobs?.includes('coverLetter')) {
    if (!config.coverLetter?.template) {
      errors.push('coverLetter.template is required when coverLetter job is enabled.');
    } else if (!hasFile(config.coverLetter.template)) {
      errors.push(`Missing cover letter template file: ${config.coverLetter.template}`);
    }
    if (!config.coverLetter?.refPlaceholder) {
      errors.push('coverLetter.refPlaceholder is required.');
    }
  }

  const signingEnabled = config.enabledJobs?.some((j) =>
    ['designDrawing', 'checkCert', 'iceCert'].includes(j)
  );
  if (signingEnabled) {
    if (!config.signing?.signature) {
      errors.push('signing.signature is required when signing jobs are enabled.');
    } else if (!hasFile(config.signing.signature)) {
      errors.push(`Missing signature image file: ${config.signing.signature}`);
    }
  }

  return { valid: errors.length === 0, errors };
}
