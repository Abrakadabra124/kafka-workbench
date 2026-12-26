import { test as base, expect } from '@playwright/test';

// Standalone tests must never discover or update an Academy running on the host.
export const test = base.extend({
  context: async ({ context }, use) => {
    await context.route('http://127.0.0.1:8740/**', (route) => {
      const cors = {
        'Access-Control-Allow-Origin': new URL(route.request().frame().url()).origin,
        'Access-Control-Allow-Credentials': 'true',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
      };
      return route.fulfill({ headers: cors, json: { account: null } });
    });
    await use(context);
  },
});
export { expect };
