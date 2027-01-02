/** @param {string} cron @param {number} scheduledTime */
export function makeScheduledController(cron, scheduledTime) {
  return { type: 'scheduled', cron, scheduledTime, noRetry() {} };
}
