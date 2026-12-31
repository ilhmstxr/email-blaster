import { DatabaseSync } from 'node:sqlite';
import { getConfig } from '../config.js';
import { getDb, getRolling24hSentCount, nowIso } from '../db/database.js';
import { decryptJson } from './crypto.js';
import {
  ClassifiedSendError,
  OutgoingEmailPayload,
  SenderAuthType,
  SenderProfileContext,
  SendResult,
  sendEmailWithProfile,
} from './gmail-sender.js';
import {
  renderBodyHtmlTemplate,
  renderSubjectTemplate,
  wrapInEditorialEmailLayout,
} from './template.js';

export type MailSenderFn = (
  profile: SenderProfileContext,
  payload: OutgoingEmailPayload
) => Promise<SendResult>;

const MAX_ATTEMPTS = 3;

export class BlastWorker {
  private timer: NodeJS.Timeout | null = null;
  private processing = false;
  private readonly lastSentAtBySender = new Map<number, number>();
  private readonly retryAfterByDelivery = new Map<number, number>();
  private readonly senderFn: MailSenderFn;
  private readonly getDatabase: () => DatabaseSync;

  constructor(options?: { senderFn?: MailSenderFn; getDatabase?: () => DatabaseSync }) {
    this.senderFn = options?.senderFn || sendEmailWithProfile;
    this.getDatabase = options?.getDatabase || getDb;
  }

  public start(pollIntervalMs = 800): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, pollIntervalMs);
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  public triggerImmediate(): void {
    void this.tick();
  }

  public async tick(): Promise<boolean> {
    if (this.processing) return false;
    this.processing = true;

    try {
      const db = this.getDatabase();
      const config = getConfig();

      const activeCampaigns = db
        .prepare(
          `SELECT
             c.*,
             sp.sender_email,
             sp.sender_name,
             sp.reply_to,
             sp.auth_type,
             sp.encrypted_credentials,
             sp.daily_quota,
             sp.rate_per_minute
           FROM campaigns c
           INNER JOIN sender_profiles sp ON sp.id = c.sender_profile_id
           WHERE c.status = 'SENDING'
           ORDER BY c.started_at ASC, c.id ASC`
        )
        .all() as Array<Record<string, unknown>>;

      for (const campaign of activeCampaigns) {
        const campaignId = Number(campaign.id);
        const senderId = Number(campaign.sender_profile_id);
        const ratePerMin = Math.max(1, Number(campaign.rate_per_minute || 25));
        const dailyQuota = Math.max(1, Number(campaign.daily_quota || 1800));
        const minIntervalMs = Math.ceil(60_000 / ratePerMin);

        const lastSentMs = this.lastSentAtBySender.get(senderId) || 0;
        if (Date.now() - lastSentMs < minIntervalMs) {
          continue;
        }

        // Check if daily quota reached
        const sentLast24h = getRolling24hSentCount(db, senderId);
        if (sentLast24h >= dailyQuota) {
          db.prepare(
            `UPDATE campaigns
             SET status = 'PAUSED',
                 pause_reason = ?,
                 updated_at = ?
             WHERE id = ?`
          ).run(
            `Kuota pengiriman 24 jam (${sentLast24h}/${dailyQuota}) telah tercapai. Kampanye dijeda otomatis agar akun Google aman.`,
            nowIso(),
            campaignId
          );
          continue;
        }

        // Fetch next pending delivery
        const pendingRows = db
          .prepare(
            `SELECT * FROM campaign_deliveries
             WHERE campaign_id = ? AND status = 'PENDING'
             ORDER BY id ASC
             LIMIT 20`
          )
          .all(campaignId) as Array<Record<string, unknown>>;

        if (pendingRows.length === 0) {
          this.refreshCampaignCounters(db, campaignId, true);
          continue;
        }

        const nowMs = Date.now();
        const delivery = pendingRows.find((row) => {
          const retryAt = this.retryAfterByDelivery.get(Number(row.id)) || 0;
          return nowMs >= retryAt;
        });

        if (!delivery) {
          continue;
        }

        await this.processSingleDelivery(db, config.appSecret, campaign, delivery);
        return true;
      }

      return false;
    } finally {
      this.processing = false;
    }
  }

  private async processSingleDelivery(
    db: DatabaseSync,
    appSecret: string,
    campaign: Record<string, unknown>,
    delivery: Record<string, unknown>
  ): Promise<void> {
    const campaignId = Number(campaign.id);
    const deliveryId = Number(delivery.id);
    const senderId = Number(campaign.sender_profile_id);

    // Re-verify campaign is still SENDING and delivery is still PENDING (idempotency guard)
    const freshCheck = db
      .prepare(
        `SELECT d.status AS delivery_status, c.status AS campaign_status
         FROM campaign_deliveries d
         INNER JOIN campaigns c ON c.id = d.campaign_id
         WHERE d.id = ?`
      )
      .get(deliveryId) as { delivery_status: string; campaign_status: string } | undefined;

    if (
      !freshCheck ||
      freshCheck.delivery_status !== 'PENDING' ||
      freshCheck.campaign_status !== 'SENDING'
    ) {
      return;
    }

    let credentials: Record<string, string>;
    try {
      credentials = decryptJson<Record<string, string>>(
        String(campaign.encrypted_credentials),
        appSecret
      );
    } catch (err) {
      db.prepare(
        `UPDATE campaigns SET status = 'PAUSED', pause_reason = ?, updated_at = ? WHERE id = ?`
      ).run(`Gagal mendekripsi kredensial pengirim: ${(err as Error).message}`, nowIso(), campaignId);
      return;
    }

    const profile: SenderProfileContext = {
      id: senderId,
      senderEmail: String(campaign.sender_email),
      senderName: String(campaign.sender_name),
      replyTo: campaign.reply_to ? String(campaign.reply_to) : null,
      authType: String(campaign.auth_type) as SenderAuthType,
      credentials,
    };

    let variables: Record<string, unknown> = {};
    try {
      variables = JSON.parse(String(delivery.variables_json || '{}'));
    } catch {
      variables = {};
    }
    variables.email = String(delivery.email);
    if (delivery.recipient_name && !variables.name) {
      variables.name = String(delivery.recipient_name);
    }

    const renderedSubject = renderSubjectTemplate(String(campaign.subject_template), variables);
    let renderedHtml = renderBodyHtmlTemplate(String(campaign.body_html_template), variables);

    if (Number(campaign.wrap_editorial_layout) === 1) {
      renderedHtml = wrapInEditorialEmailLayout({
        bodyHtml: renderedHtml,
        senderName: profile.senderName,
        senderEmail: profile.senderEmail,
        subject: renderedSubject,
      });
    }

    const attachment =
      campaign.attachment_path && campaign.attachment_name
        ? {
            filename: String(campaign.attachment_name),
            path: String(campaign.attachment_path),
          }
        : null;

    const attempts = Number(delivery.attempts || 0) + 1;
    this.lastSentAtBySender.set(senderId, Date.now());

    try {
      const sendRes = await this.senderFn(profile, {
        toEmail: String(delivery.email),
        toName: delivery.recipient_name ? String(delivery.recipient_name) : null,
        subject: renderedSubject,
        html: renderedHtml,
        attachment,
      });

      const sentAt = nowIso();
      this.retryAfterByDelivery.delete(deliveryId);

      db.exec('BEGIN');
      try {
        db.prepare(
          `UPDATE campaign_deliveries
           SET status = 'SENT',
               gmail_message_id = ?,
               attempts = ?,
               error_message = NULL,
               sent_at = ?,
               updated_at = ?
           WHERE id = ?`
        ).run(sendRes.messageId, attempts, sentAt, sentAt, deliveryId);

        db.prepare(
          `INSERT INTO send_audit_logs (sender_profile_id, campaign_id, recipient_email, is_test, gmail_message_id, sent_at)
           VALUES (?, ?, ?, 0, ?, ?)`
        ).run(senderId, campaignId, String(delivery.email), sendRes.messageId, sentAt);

        this.refreshCampaignCounters(db, campaignId, false);
        db.exec('COMMIT');
      } catch (txErr) {
        db.exec('ROLLBACK');
        throw txErr;
      }
    } catch (err) {
      const isRetryable = err instanceof ClassifiedSendError ? err.retryable : false;
      const errMessage = (err as Error).message || 'Kesalahan pengiriman tidak diketahui.';
      const now = nowIso();

      if (isRetryable && attempts < MAX_ATTEMPTS) {
        this.retryAfterByDelivery.set(deliveryId, Date.now() + attempts * 15_000);
        db.prepare(
          `UPDATE campaign_deliveries
           SET attempts = ?,
               error_message = ?,
               updated_at = ?
           WHERE id = ?`
        ).run(attempts, `Percobaan ${attempts}/${MAX_ATTEMPTS} tertunda: ${errMessage}`, now, deliveryId);
      } else {
        this.retryAfterByDelivery.delete(deliveryId);
        db.prepare(
          `UPDATE campaign_deliveries
           SET status = 'FAILED',
               attempts = ?,
               error_message = ?,
               updated_at = ?
           WHERE id = ?`
        ).run(attempts, errMessage, now, deliveryId);

        this.refreshCampaignCounters(db, campaignId, false);
      }
    }
  }

  public refreshCampaignCounters(
    db: DatabaseSync,
    campaignId: number,
    forceCompleteCheck: boolean
  ): void {
    const counts = db
      .prepare(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN status = 'SENT' THEN 1 ELSE 0 END) AS sent,
           SUM(CASE WHEN status = 'FAILED' THEN 1 ELSE 0 END) AS failed,
           SUM(CASE WHEN status = 'PENDING' THEN 1 ELSE 0 END) AS pending
         FROM campaign_deliveries
         WHERE campaign_id = ?`
      )
      .get(campaignId) as {
      total: number;
      sent: number;
      failed: number;
      pending: number;
    };

    const total = Number(counts?.total || 0);
    const sent = Number(counts?.sent || 0);
    const failed = Number(counts?.failed || 0);
    const pending = Number(counts?.pending || 0);
    const now = nowIso();

    if (pending === 0 && (total > 0 || forceCompleteCheck)) {
      db.prepare(
        `UPDATE campaigns
         SET total_recipients = ?,
             sent_count = ?,
             failed_count = ?,
             status = CASE WHEN status = 'SENDING' THEN 'COMPLETED' ELSE status END,
             completed_at = CASE WHEN status = 'SENDING' THEN ? ELSE completed_at END,
             pause_reason = NULL,
             updated_at = ?
         WHERE id = ?`
      ).run(total, sent, failed, now, now, campaignId);
    } else {
      db.prepare(
        `UPDATE campaigns
         SET total_recipients = ?,
             sent_count = ?,
             failed_count = ?,
             updated_at = ?
         WHERE id = ?`
      ).run(total, sent, failed, now, campaignId);
    }
  }
}
