const retryableStatuses = new Set([408, 425, 429, 500, 502, 503, 504]);
const retryableCodes = new Set(["ECONNRESET", "ETIMEDOUT", "EPIPE", "ECONNREFUSED"]);

function isRetryable(error) {
  return error?.retryable === true
    || retryableStatuses.has(error?.status)
    || retryableCodes.has(error?.code);
}

async function retry(operation, { maxRetries, delay, roundId, stage }) {
  let retries = 0;
  while (true) {
    try {
      return { value: await operation(), retries };
    } catch (error) {
      if (!isRetryable(error) || retries >= maxRetries) {
        error.flowStage = stage;
        throw error;
      }
      retries += 1;
      await delay({ roundId, stage, attempt: retries, error });
    }
  }
}

function errorSummary(error) {
  return {
    status: Number.isInteger(error?.status) ? error.status : null,
    code: typeof error?.code === "string" ? error.code : null,
    message: typeof error?.message === "string" ? error.message : "flow failed",
  };
}

export async function runProvisioningRounds({
  count,
  concurrency = 1,
  maxRetries = 2,
  delay = async () => {},
  flow,
}) {
  if (!Number.isInteger(count) || count < 1 || count > 1000) {
    throw new RangeError("count must be an integer from 1 to 1000");
  }
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 32) {
    throw new RangeError("concurrency must be an integer from 1 to 32");
  }
  if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 10) {
    throw new RangeError("maxRetries must be an integer from 0 to 10");
  }
  for (const method of ["ensureAccount", "findKey", "createKey", "verifyKey", "persist"]) {
    if (typeof flow?.[method] !== "function") throw new TypeError(`flow.${method} must be a function`);
  }

  const results = new Array(count);
  let nextIndex = 0;

  async function runOne(index) {
    const roundId = `round-${String(index + 1).padStart(4, "0")}`;
    const keyName = `stability-${roundId}`;
    const retries = {};
    let stage = "account";

    try {
      const accountResult = await retry(
        () => flow.ensureAccount({ roundId }),
        { maxRetries, delay, roundId, stage },
      );
      retries.account = accountResult.retries;
      const account = accountResult.value;

      stage = "key";
      const keyResult = await retry(async () => {
        const existing = await flow.findKey({ accountId: account.id, keyName, roundId });
        return existing ?? flow.createKey({ accountId: account.id, keyName, roundId });
      }, { maxRetries, delay, roundId, stage });
      retries.key = keyResult.retries;
      const key = await keyResult.value;

      stage = "verify";
      const verifyResult = await retry(
        () => flow.verifyKey({ accountId: account.id, key, roundId }),
        { maxRetries, delay, roundId, stage },
      );
      retries.verify = verifyResult.retries;

      stage = "persist";
      const persistResult = await retry(
        () => flow.persist({ roundId, accountId: account.id, keyName, key }),
        { maxRetries, delay, roundId, stage },
      );
      retries.persist = persistResult.retries;

      return {
        roundId,
        accountId: account.id,
        keyId: key.id,
        status: "ok",
        retries,
      };
    } catch (error) {
      return {
        roundId,
        status: "failed",
        stage: error.flowStage ?? stage,
        retries,
        error: errorSummary(error),
      };
    }
  }

  async function worker() {
    while (true) {
      const index = nextIndex++;
      if (index >= count) return;
      results[index] = await runOne(index);
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, count) }, () => worker()));
  return results;
}
