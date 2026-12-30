const { test } = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const {
  createReviewerHttpServer,
} = require("../.test-dist/server/src/reviewer-http.js");

const SECRET = "reviewer-shared-secret-for-tests";
const JOB_ID = "a".repeat(64);
const LEASE_TOKEN = "123e4567-e89b-42d3-a456-426614174000";

async function withServer(dependencies, callback) {
  const server = createReviewerHttpServer(dependencies);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  try {
    await callback(`http://127.0.0.1:${address.port}`);
  } finally {
    server.close();
    await once(server, "close");
  }
}

function request(url, options = {}) {
  return fetch(url, {
    ...options,
    headers: {
      authorization: `Bearer ${SECRET}`,
      "content-type": "application/json",
      ...options.headers,
    },
  });
}

test("health is available without reviewer dependencies", async () => {
  await withServer({}, async (url) => {
    const response = await fetch(`${url}/health`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: "ok" });
  });
});

test("valid authenticated ownership is authorized before processing", async () => {
  const order = [];
  const ownership = { jobId: JOB_ID, leaseToken: LEASE_TOKEN };
  await withServer({
    sharedSecret: SECRET,
    authorizeJob: async (received) => {
      order.push("authorize");
      assert.deepEqual(received, ownership);
      return true;
    },
    processJob: async (received) => {
      order.push("process");
      assert.deepEqual(received, ownership);
    },
  }, async (url) => {
    const response = await request(`${url}/review`, {
      method: "POST",
      body: JSON.stringify(ownership),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: "completed" });
    assert.deepEqual(order, ["authorize", "process"]);
  });
});

test("missing or invalid authentication fails closed", async () => {
  let authorized = false;
  await withServer({
    sharedSecret: SECRET,
    authorizeJob: async () => {
      authorized = true;
      return true;
    },
    processJob: async () => {},
  }, async (url) => {
    const noCredential = await fetch(`${url}/review`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jobId: JOB_ID, leaseToken: LEASE_TOKEN }),
    });
    assert.equal(noCredential.status, 401);

    const wrongCredential = await request(`${url}/review`, {
      method: "POST",
      headers: { authorization: "Bearer wrong-secret" },
      body: JSON.stringify({ jobId: JOB_ID, leaseToken: LEASE_TOKEN }),
    });
    assert.equal(wrongCredential.status, 401);
    assert.equal(authorized, false);
  });
});

test("missing authentication configuration or authorization dependency fails closed", async () => {
  await withServer({
    authorizeJob: async () => true,
    processJob: async () => assert.fail("must not process without shared secret"),
  }, async (url) => {
    const response = await request(`${url}/review`, {
      method: "POST",
      body: JSON.stringify({ jobId: JOB_ID, leaseToken: LEASE_TOKEN }),
    });
    assert.equal(response.status, 503);
  });

  await withServer({
    sharedSecret: SECRET,
    processJob: async () => assert.fail("must not process without authorization"),
  }, async (url) => {
    const response = await request(`${url}/review`, {
      method: "POST",
      body: JSON.stringify({ jobId: JOB_ID, leaseToken: LEASE_TOKEN }),
    });
    assert.equal(response.status, 503);
  });
});

test("invalid or expired ownership is rejected before processing", async () => {
  let processed = false;
  await withServer({
    sharedSecret: SECRET,
    authorizeJob: async () => false,
    processJob: async () => {
      processed = true;
    },
  }, async (url) => {
    const response = await request(`${url}/review`, {
      method: "POST",
      body: JSON.stringify({ jobId: JOB_ID, leaseToken: LEASE_TOKEN }),
    });
    assert.equal(response.status, 409);
    assert.equal(processed, false);
  });
});

test("invalid job identifiers, lease tokens, and extra payload fields are rejected", async () => {
  let authorized = false;
  await withServer({
    sharedSecret: SECRET,
    authorizeJob: async () => {
      authorized = true;
      return true;
    },
    processJob: async () => {},
  }, async (url) => {
    for (const body of [
      { jobId: "invalid", leaseToken: LEASE_TOKEN },
      { jobId: JOB_ID, leaseToken: "invalid" },
      { jobId: JOB_ID, leaseToken: LEASE_TOKEN, payload: { raw: true } },
    ]) {
      const response = await request(`${url}/review`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      assert.equal(response.status, 400);
    }
    assert.equal(authorized, false);
  });
});

test("request size and content type are enforced", async () => {
  await withServer({
    sharedSecret: SECRET,
    authorizeJob: async () => true,
    processJob: async () => {},
    maxBodyBytes: 64,
  }, async (url) => {
    const tooLarge = await request(`${url}/review`, {
      method: "POST",
      body: JSON.stringify({ jobId: JOB_ID, leaseToken: LEASE_TOKEN }),
    });
    assert.equal(tooLarge.status, 413);

    const wrongType = await request(`${url}/review`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "payload",
    });
    assert.equal(wrongType.status, 415);
  });
});

test("authorization dependency failures return unavailable without processing", async () => {
  let processed = false;
  await withServer({
    sharedSecret: SECRET,
    authorizeJob: async () => {
      throw new Error("authorization backend details");
    },
    processJob: async () => {
      processed = true;
    },
  }, async (url) => {
    const response = await request(`${url}/review`, {
      method: "POST",
      body: JSON.stringify({ jobId: JOB_ID, leaseToken: LEASE_TOKEN }),
    });
    assert.equal(response.status, 503);
    assert.equal(await response.text().then((text) => text.includes("authorization backend details")), false);
    assert.equal(processed, false);
  });
});
