const cron = require('node-cron');
const { cleanupOldData } = require('../services/s3Service');
const { syncCameraStatus } = require('../services/ezvizService');
const { autoCaptureDueCameras, retryFailedAnalyses } = require('./captureJob');
const { sendCardReminders } = require('../services/maintenanceService');
const { sendWeeklyReports } = require('../services/reportService');
const { sendDueReports } = require('../services/reportScheduleService');
const { sendMorningBriefs } = require('../services/morningBriefService');
const { sendMonthlyVietGapLogs } = require('../services/vietgapService');
const { sendHarvestReminders } = require('../services/harvestService');
const { sendWeatherAlerts } = require('../services/weatherRiskService');
const { sendOrgDigests } = require('../services/orgReminderService');
const { syncPending: syncTrainingData } = require('../services/trainingSync');
const { resyncAll: resyncEzvizPolicies } = require('../services/ezvizRamService');
const { TIMEZONE } = require('../services/captureSchedule');
const jobStatus = require('../services/jobStatus');

/**
 * Wrap a job so a tick is skipped while the previous run is still going
 * (a slow EZVIZ/S3 call must not stack up runs). `id` names it in the admin pipeline monitor.
 */
function exclusive(name, job, id) {
    let running = false;
    return async () => {
        if (running) {
            console.warn(`⏭️ ${name} still running, skipping this tick`);
            if (id) jobStatus.skipped(id);
            return;
        }
        running = true;
        try {
            await (id ? jobStatus.track(id, job) : job());
        } catch (err) {
            console.error(`❌ ${name} failed:`, err.message);
        } finally {
            running = false;
        }
    };
}

const cleanupJob = exclusive('Retention cleanup', () => cleanupOldData(), 'cleanup');
const captureJob = exclusive('Capture', () => autoCaptureDueCameras(), 'capture');
const statusSyncJob = exclusive('Camera status sync', syncCameraStatus, 'statusSync');
const cardReminderJob = exclusive('Card reminders', async () => ({ sent: await sendCardReminders() }), 'cardReminders');
const weeklyReportJob = exclusive('Weekly reports', async () => ({ sent: await sendWeeklyReports() }), 'weeklyReports');
const morningBriefJob = exclusive('Morning briefs', () => sendMorningBriefs(), 'morningBriefs');
const vietgapJob = exclusive('VietGAP records', () => sendMonthlyVietGapLogs(), 'vietgapMonthly');
const weatherJob = exclusive('Weather warnings', () => sendWeatherAlerts(), 'weatherAlerts');
const harvestJob = exclusive('Harvest reminders', () => sendHarvestReminders(), 'harvestReminders');
const orgDigestJob = exclusive('Cooperative digests', () => sendOrgDigests(), 'orgDigests');
const scheduledReportJob = exclusive('Scheduled reports', async () => ({ sent: await sendDueReports() }), 'scheduledReports');
const pestCountJob = exclusive('Pest count backfill', async () => ({
    photos: await require('../services/migrations').backfillPestCounts({ since: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000) })
}), 'pestCount');
const trainingSyncJob = exclusive('Training sync', () => syncTrainingData(), 'trainingSync');
const aiRetryJob = exclusive('AI analysis retry', () => retryFailedAnalyses(), 'aiRetry');
const planRetentionJob = exclusive('Plan retention', () => require('../services/planRetention').cleanupByPlanRetention(), 'planRetention');
const selfRegisteredJob = exclusive('Unclaimed camera cleanup', () => require('../services/registrationService').cleanupSelfRegistered(), 'selfRegistered');
// The simulated demo farm's new photos (no-op unless Admin > System turns it on)
const demoSimJob = exclusive('Demo simulation', async () => {
    const result = await require('../services/demoSim').runDaily();
    return result ? { released: result.released || 0, failed: result.failed || 0 } : { released: 0 };
}, 'demoSim');
// Firmware updates: send pending ones to awake cameras, settle stale ones, automatic updates
const firmwareJob = exclusive('Firmware updates', () => require('../services/firmwareService').sweep(), 'firmware');
// Reports guests made in sessions that have ended (services/guestAccess.js)
const guestReportJob = exclusive('Guest report cleanup', async () => ({ removed: await require('../services/guestAccess').cleanupGuestReports() }));
const billingJob = exclusive('Billing reminders', () => require('../services/billingService').runDaily(), 'billing');
// Events the CamOS server sent while FlyBot did not listen (services/camosServerService.js); a no-op until it is set up
const camosServerJob = exclusive('CamOS server catch-up', () => require('../services/camosServerService').catchUp(), 'camosServer');
const ezvizPolicyJob = exclusive('EZVIZ sub-account policies', async () => ({ changed: await resyncEzvizPolicies() }), 'ezvizPolicies');

/**
 * Start scheduled tasks (Cron Jobs)
 */
function startCronJobs() {
    // Cleanup old data: Every 60 minutes
    cron.schedule('*/60 * * * *', () => {
        cleanupJob();
    });

    // Photos stored without a pest count (e.g. by an older server during a rollout): every hour
    cron.schedule('20 * * * *', () => {
        pestCountJob();
    });

    // Reports emailed on their schedule: shortly after every hour
    cron.schedule('5 * * * *', () => {
        scheduledReportJob();
    });

    // Sync camera online/offline status: Every 1 minute
    cron.schedule('*/1 * * * *', () => {
        statusSyncJob();
    });

    // Snapshot capture & AI recognition: check every 5 minutes which cameras are due
    // (each camera has its own interval and optional daytime-only setting)
    cron.schedule('*/5 * * * *', () => {
        captureJob();
    });

    // Sticky card reminders: every morning, local time
    cron.schedule('0 7 * * *', () => {
        cardReminderJob();
    }, { timezone: TIMEZONE });

    // Morning brief for those who turned it on: every day, local time
    cron.schedule('30 6 * * *', () => {
        morningBriefJob();
    }, { timezone: TIMEZONE });

    // Weather warnings for the next days: in the evening, to plan the morning, local time
    cron.schedule('0 17 * * *', () => {
        weatherJob();
    }, { timezone: TIMEZONE });

    // Pre-harvest intervals ending today: before the day's work, local time
    cron.schedule('0 6 * * *', () => {
        harvestJob();
    }, { timezone: TIMEZONE });

    // Last month's pesticide-use record (VietGAP) for those who turned it on: the 1st, local time
    cron.schedule('0 7 1 * *', () => {
        vietgapJob();
    }, { timezone: TIMEZONE });

    // Members to visit, for cooperative owners and managers: Monday morning, local time
    cron.schedule('0 7 * * 1', () => {
        orgDigestJob();
    }, { timezone: TIMEZONE });

    // Weekly report: Monday morning, local time
    cron.schedule('30 7 * * 1', () => {
        weeklyReportJob();
    }, { timezone: TIMEZONE });

    // Reviewed photos to Roboflow (no-op unless configured and turned on)
    // CamOS server events missed by the webhook: every hour, at minute 40
    cron.schedule('40 * * * *', () => {
        camosServerJob();
    });

    cron.schedule('*/15 * * * *', () => {
        trainingSyncJob();
    });

    // The simulated demo farm: the photos due since the last run, every 30 minutes
    cron.schedule('12,42 * * * *', () => {
        demoSimJob();
    });

    // Photos the AI failed on at capture: analyzed again, every 15 minutes (off the capture minute)
    cron.schedule('7,22,37,52 * * * *', () => {
        aiRetryJob();
    });

    // Photos older than the workspace plan keeps them (only with PLAN_RETENTION=true)
    cron.schedule('47 * * * *', () => {
        planRetentionJob();
    });

    // Self-registered cameras: unclaimed photos after 24 h, never-claimed cameras after 7 days
    cron.schedule('41 * * * *', () => {
        selfRegisteredJob();
    });

    // Firmware updates (services/firmwareService.js): every 5 minutes, off the capture minute
    cron.schedule('3,8,13,18,23,28,33,38,43,48,53,58 * * * *', () => {
        firmwareJob();
    });
    // Plans paid online: renewal reminders (7 days, 1 day, ended) and unfinished checkouts
    cron.schedule('15 8 * * *', () => {
        billingJob();
    }, { timezone: TIMEZONE });

    // Removed camera access leaves the EZVIZ sub-accounts within the hour (no-op unless EZVIZ_RAM_TOKENS)
    cron.schedule('17 * * * *', () => {
        ezvizPolicyJob();
    });

    // Guest reports: within 15 minutes of the end of their session
    cron.schedule('4,19,34,49 * * * *', () => {
        guestReportJob();
    });

    console.log("⏰ Periodic Cron jobs initialized.");
}

module.exports = {
    startCronJobs
};
