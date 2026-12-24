// A pretend project that receives signed updates: npm run demo:receiver
import { createServer } from 'node:http';
import { DEMO_PORT, DEMO_WEBHOOK_URL, openDemoStore } from './demo-store.js';

const store = await openDemoStore();
const server = createServer(async (req, res) => {
  await store.handle(req, res);
  const [latest] = await store.inbox.find().sort({ receivedAt: -1 }).limit(1).toArray();
  console.log(`answered ${res.statusCode}${res.statusCode === 200 ? `: ${latest?.type}, ${latest?.outcome}` : ''}`);
});
server.listen(DEMO_PORT, '127.0.0.1', () => console.log(`Demo Store listens at ${DEMO_WEBHOOK_URL}`));
const timer = setInterval(() => store.poll().catch((error) => console.log(`poll failed: ${error.message}`)), 15_000);
for (const name of ['SIGINT', 'SIGTERM']) {
  process.on(name, () => {
    clearInterval(timer);
    server.close(async () => {
      await store.client.close();
      process.exit(0);
    });
    server.closeAllConnections();
  });
}
