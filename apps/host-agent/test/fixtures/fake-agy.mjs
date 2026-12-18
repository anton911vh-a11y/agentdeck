#!/usr/bin/env node
const delay = Number(process.env.FAKE_AGY_DELAY_MS || "0");
const payload = {
  status: "SUCCESS",
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.5, reset_time: "2026-12-20T09:55:34Z" },
            { id: "gemini-5h", window: "5h", disabled: true, remaining_fraction: 0.9999 },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            { id: "3p-weekly", window: "weekly", remaining_fraction: 1 },
            { id: "3p-5h", window: "5h", remaining_fraction: 1 },
          ],
        },
      ],
    },
  },
};
setTimeout(() => {
  process.stdout.write(JSON.stringify(payload));
}, delay);
