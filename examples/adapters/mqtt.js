import { Client } from 'k6/x/mqtt';
import { clearTimeout, setTimeout } from 'k6/timers';

export default function mqttRoundTrip(input, { tags }) {
  const client = new Client({ ...input.client, tags });
  const encoded = JSON.stringify(input.payload);
  const qos = input.qos ?? 1;
  return new Promise((resolve) => {
    let started;
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const elapsedMs = ok ? Date.now() - started : undefined;
      try {
        if (client.connected) client.end();
      } finally {
        resolve({ ok, elapsedMs });
      }
    };
    const timer = setTimeout(() => finish(false), input.timeoutMs ?? 5000);
    client.on('connect', async () => {
      try {
        await client.subscribeAsync(input.topic, { qos });
        if (settled) return;
        started = Date.now();
        await client.publishAsync(input.topic, encoded, { qos });
      } catch {
        finish(false);
      }
    });
    client.on('message', (topic, bytes) => {
      if (topic === input.topic && new TextDecoder().decode(bytes) === encoded) finish(true);
    });
    client.on('end', () => finish(false));
    client.on('error', () => finish(false));
    try {
      client.connect(input.broker, input.connect);
    } catch {
      finish(false);
    }
  });
}
