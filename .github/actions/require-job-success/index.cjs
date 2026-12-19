function readJobs(input) {
  let results;
  try {
    results = JSON.parse(input);
  } catch {
    throw new Error('The results input must be a JSON object.');
  }
  if (!results || typeof results !== 'object' || Array.isArray(results)) {
    throw new Error('The results input must be a JSON object.');
  }

  const jobs = Object.entries(results);
  if (jobs.length === 0) {
    throw new Error('The results input has no direct dependencies.');
  }
  return jobs;
}

try {
  const jobs = readJobs(process.env.INPUT_RESULTS);
  const unsuccessfulStatuses = new Set(['failure', 'cancelled', 'skipped']);
  let failures = 0;
  for (const [id, job] of jobs) {
    if (!/^[a-zA-Z_][a-zA-Z0-9_-]*$/u.test(id)) {
      throw new Error('The results input contains an invalid job ID.');
    }
    const result = job?.result;
    if (result === 'success') continue;

    failures += 1;
    const description = unsuccessfulStatuses.has(result) ? result : 'missing or invalid result';
    console.error(`Required job ${id}: ${description}.`);
  }
  if (failures > 0) {
    process.exitCode = 1;
  } else {
    console.log(`All ${jobs.length} required jobs succeeded.`);
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
