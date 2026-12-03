import { queueEmail, donationImpactFollowup, bookUpsell, daysFromNow } from '../email/_send.js';
import { generateInvoice, invoicePublicLink } from '../invoices/generate.js';
import { sendGuitarReceipt, guitarBuyer } from '../guitar/_receipt.js';
import { escapeHtml } from './_shared.js';

// Shared settlement for confirmed payments, gateway-agnostic.
// Called by the ExpressPay callback, the Moolre callback, the crypto webhook,
// and the Moolre callback path. Moves money state + comms in one place.
//
// p = { tx_ref, amount, currency, name, email, phone, gateway, gatewayTxId, raw }
// raw carries provider-specific payload (plan/subscription fields) when present.
export async function settlePaidTx(env, db, p) {
  var tx_ref = p.tx_ref;
  var verifiedAmount = p.amount;
  var verifiedCurrency = p.currency || 'GHS';
  var verifiedStatus = p.status || 'successful';
  var donor_name = p.name || '';
  var donor_email = p.email || '';
  var donor_phone = p.phone || '';
  var flw_id = p.gatewayTxId || '';
  var data = p.raw || {};
  var event = p.event || 'charge.completed';
  var created_at = new Date().toISOString();

  // Only donation-like references belong in the donations ledger. Product
  // flows (guitar, memberships, books, store, bookings, upgrades) are tracked
  // in their own tables and must not create phantom donation rows.
  var isDonationRef = !/^(GUITAR_|guitar_|tier_|memb_|sub_|books_|bookpw_|store_|booking_|upgrade_)/.test(tx_ref);
  var alreadySettled = false;
  if (isDonationRef) {
    // Atomic claim: only a still-pending row may be moved to the verified
    // terminal status. A replayed callback cannot re-run the whole settlement
    // (no duplicate receipts/invoices), and no second worker can claim the row.
    var donUpd = await db.prepare(
      `UPDATE donations SET amount = ?, currency = ?, status = ?, flw_id = ?, donor_phone = ?
       WHERE tx_ref = ? AND status = ?`
    ).bind(verifiedAmount, verifiedCurrency, verifiedStatus, flw_id, donor_phone, tx_ref, 'pending').run();
    if (!donUpd || !donUpd.meta || !donUpd.meta.changes) {
      var existing = await db.prepare('SELECT status FROM donations WHERE tx_ref = ?').bind(tx_ref).first().catch(function () { return null; });
      if (existing) {
        // Terminal row: this is a replay, not a new payment. Skip all side effects.
        alreadySettled = true;
      } else {
        await db.prepare(
          `INSERT INTO donations (tx_ref, amount, currency, donor_name, donor_email, donor_phone, status, flw_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).bind(tx_ref, verifiedAmount, verifiedCurrency, donor_name, donor_email, donor_phone, verifiedStatus, flw_id, created_at).run();
      }
    }
    if (alreadySettled) return;
  }

  // Attribute donation to campaign if tx_ref starts with camp_
  if (tx_ref.startsWith('camp_') && event === 'charge.completed') {
    var campSlug = tx_ref.split('_')[1] || '';
    if (campSlug) {
      try {
        var campRow = await db.prepare("SELECT id FROM campaigns WHERE slug = ?").bind(campSlug).first();
        if (campRow) {
          await db.prepare("UPDATE donations SET campaign_id = ?, metadata = json_set(COALESCE(NULLIF(metadata,''), '{}'), '$.campaign_slug', ?) WHERE tx_ref = ?").bind(campRow.id, campSlug, tx_ref).run();
        }
      } catch (_ce) {}
    }
  }

  // Guitar unlock (tx_ref prefix: GUITAR_): complete the pending payment,
  // ensure stats, send the purchase receipt. Lowercase legacy guitar_ refs
  // keep the welcome email below.
  if (event === 'charge.completed' && tx_ref.startsWith('GUITAR_')) {
    try {
      var gExisting = await db.prepare("SELECT status FROM guitar_payments WHERE flw_tx_ref = ?").bind(tx_ref).first();
      if (!gExisting || gExisting.status !== 'completed') {
        await db.prepare("UPDATE guitar_payments SET status = 'completed' WHERE flw_tx_ref = ?").bind(tx_ref).run();
        var gPay = await db.prepare('SELECT user_id, email, plan FROM guitar_payments WHERE flw_tx_ref = ?').bind(tx_ref).first();
        if (gPay && gPay.user_id) {
          await db.prepare(
            'INSERT INTO guitar_user_stats (user_id, total_xp, level, updated_at) VALUES (?, 0, 1, datetime(\'now\')) ON CONFLICT(user_id) DO NOTHING'
          ).bind(gPay.user_id).run();
        }
        var gBuyer = await guitarBuyer(db, tx_ref, (gPay && gPay.email) || donor_email);
        await sendGuitarReceipt(env, { email: gBuyer.email, name: gBuyer.name, phone: gBuyer.phone, txRef: tx_ref, amount: verifiedAmount, plan: (gPay && gPay.plan) || 'full' });
      }
    } catch (_e) {}
  }

  // Mark guitar course enrollment
  if (event === 'charge.completed' && tx_ref.startsWith('guitar_')) {
    try {
      await queueEmail(env, donor_email, donor_name, 'Welcome to Guitar: First Things First', '<div style="font-family:Georgia,serif;max-width:520px;margin:0 auto;padding:32px;color:#1E293B"><h1 style="color:#C9A84C;font-size:22px;margin:0 0 16px">🎸 Welcome to the Method</h1><p style="line-height:1.6;margin:0 0 16px">Dear ' + escapeHtml(donor_name || 'Student') + ',</p><p style="line-height:1.6;margin:0 0 16px">Your payment of <strong>GH¢ ' + escapeHtml(verifiedAmount.toFixed(0)) + '</strong> is confirmed. Your unlock is now active — seek first the system, and the songs will be added.</p><p style="line-height:1.6;margin:0 0 16px"><a href="https://studio.gabochie.com/school/guitar/learn/" style="background:#C9A84C;color:#0A1628;padding:12px 24px;border-radius:8px;text-decoration:none;font-weight:700;display:inline-block">Start Learning Now</a></p><p style="color:#64748B;font-size:12px;margin:24px 0 0">Studio Gabochie — Accra, Ghana</p></div>', 'guitar_enrollment', daysFromNow(0));
    } catch (_) {}
  }

  // Update booking status on successful charge
  if (event === 'charge.completed' && tx_ref.startsWith('booking_')) {
    await db.prepare(
      `UPDATE bookings SET status = ? WHERE payment_tx_ref = ?`
    ).bind('confirmed', tx_ref).run();
    try { await generateInvoice(env, 'booking', 'bookings', { name: donor_name, email: donor_email, company: '', phone: donor_phone, amount: verifiedAmount, currency: verifiedCurrency, tx_ref: tx_ref, items: [{ description: 'Ad Booking', quantity: 1, unit_price: verifiedAmount, total: verifiedAmount }] }); } catch (_) {}
  }

  // Mark book purchase as completed (bundle `books_` and pay-what-you-want `bookpw_`)
  if (event === 'charge.completed' && (tx_ref.startsWith('books_') || tx_ref.startsWith('bookpw_'))) {
    const customer = (data && data.customer) || {};
    const bName = donor_name || customer.name || data.full_name || '';
    const bEmail = donor_email || customer.email || data.email || '';
    await db.prepare(
      `UPDATE book_purchases SET status = 'completed', name = COALESCE(NULLIF(name, ''), ?), email = COALESCE(NULLIF(email, ''), ?) WHERE tx_ref = ?`
    ).bind(bName, bEmail, tx_ref).run();
    // Send download link email
    if (bEmail && env.BREVO_API_KEY && bEmail !== 'donor@anonymous.invalid') {
      try {
        const downloadHtml = `<!DOCTYPE html><html><head><meta charset="UTF-8"></head><body style="margin:0;padding:0;background:#F4F6FA;font-family:Georgia,serif">
        <table width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:40px 16px">
        <table width="520" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,.06)">
        <tr><td style="background:#0A1628;padding:32px;text-align:center">
        <h1 style="font-family:Georgia,serif;color:#C9A84C;font-size:24px;margin:0;letter-spacing:-.02em">Studio Gabochie</h1>
        <p style="color:#6B7F9A;font-size:12px;margin:8px 0 0">Your Books Are Ready</p>
        </td></tr>
        <tr><td style="padding:32px">
        <p style="color:#1E293B;font-size:15px;line-height:1.6;margin:0 0 20px">Dear ${escapeHtml(bName)},</p>
        <p style="color:#475569;font-size:14px;line-height:1.6;margin:0 0 24px">Thank you for your purchase! Your premium books bundle is ready to download.</p>
        <table width="100%" cellpadding="8" cellspacing="0" style="background:#F8FAFC;border-radius:8px;margin-bottom:24px">
        <tr><td style="color:#64748B;font-size:12px;padding:8px 16px">Transaction</td><td style="color:#1E293B;font-size:13px;font-weight:600;font-family:monospace;text-align:right;padding:8px 16px">${escapeHtml(tx_ref)}</td></tr>
        <tr><td style="color:#64748B;font-size:12px;padding:8px 16px;border-top:1px solid #E2E8F0">Amount</td><td style="color:#C9A84C;font-size:15px;font-weight:700;text-align:right;padding:8px 16px;border-top:1px solid #E2E8F0">GHS ${escapeHtml(verifiedAmount.toFixed(2))}</td></tr>
        </table>
        <a href="https://studio.gabochie.com/books/download?tx_ref=${escapeHtml(encodeURIComponent(tx_ref))}" style="display:inline-block;padding:14px 32px;background:#C9A84C;color:#0A1628;border-radius:8px;font-family:'Barlow Condensed',sans-serif;font-size:14px;font-weight:700;letter-spacing:.15em;text-transform:uppercase;text-decoration:none">Download Your Books</a>
        <p style="color:#64748B;font-size:12px;line-height:1.6;margin:24px 0 0">This download link is unique to your purchase. Do not share it.</p>
        </td></tr></table></td></tr></table></body></html>`;
        await fetch('https://api.brevo.com/v3/smtp/email', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'api-key': env.BREVO_API_KEY },
          body: JSON.stringify({
            sender: { name: 'Studio Gabochie', email: 'newsletter@gabochie.com' },
            to: [{ email: bEmail, name: bName }],
            subject: 'Your Books Are Ready — Studio Gabochie',
            htmlContent: downloadHtml
          })
        });
      } catch (_e) {}

      // Queue day-3 book upsell
      try {
        await queueEmail(env, bEmail, bName, 'Go Deeper with the Premium Bundle — Studio Gabochie', bookUpsell(bName), 'book_upsell', daysFromNow(3));
      } catch (_e) {}
    }
    try { await generateInvoice(env, 'books', 'book_purchases', { name: bName, email: bEmail, phone: donor_phone, amount: verifiedAmount, currency: verifiedCurrency, tx_ref: tx_ref, items: [{ description: 'Book Purchase', quantity: 1, unit_price: verifiedAmount, total: verifiedAmount }] }); } catch (_) {}
  }

  // Handle enrollment upgrade payments (tx_ref prefix: upgrade_)
  if (event === 'charge.completed' && tx_ref.startsWith('upgrade_')) {
    var upgradeResult = await db.prepare(
      `UPDATE enrollments SET status = 'active', payment_amount = ? WHERE payment_ref = ? AND status = 'sample'`
    ).bind(verifiedAmount, tx_ref).run();
    if (upgradeResult && upgradeResult.changes > 0 && donor_email && donor_email !== 'donor@anonymous.invalid' && env.BREVO_API_KEY) {
      try {
        var upgEnrollment = await db.prepare(
          'SELECT e.access_token, e.student_name, p.title FROM enrollments e JOIN programs p ON e.program_id = p.id WHERE e.payment_ref = ?'
        ).bind(tx_ref).first();
        if (upgEnrollment) {
          var upgHtml = '<!DOCTYPE html><html><head><meta charset="UTF-8"></head><body style="margin:0;padding:0;background:#F4F6FA;font-family:Georgia,serif">' +
            '<table width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:40px 16px">' +
            '<table width="520" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,.06)">' +
            '<tr><td style="background:#0A1628;padding:32px;text-align:center">' +
            '<h1 style="font-family:Georgia,serif;color:#C9A84C;font-size:24px;margin:0;letter-spacing:-.02em">Studio Gabochie</h1>' +
            '<p style="color:#6B7F9A;font-size:12px;margin:8px 0 0">Full Access Activated</p></td></tr>' +
            '<tr><td style="padding:32px">' +
            '<p style="color:#1E293B;font-size:15px;line-height:1.6;margin:0 0 20px">Dear ' + escapeHtml(upgEnrollment.student_name) + ',</p>' +
            '<p style="color:#475569;font-size:14px;line-height:1.6;margin:0 0 24px">Your full access to <strong style="color:#C9A84C">' + escapeHtml(upgEnrollment.title) + '</strong> is now active. Start learning at your own pace.</p>' +
            '<a href="https://studio.gabochie.com/dashboard/?token=' + escapeHtml(encodeURIComponent(upgEnrollment.access_token || '')) + '" style="display:inline-block;padding:14px 32px;background:#C9A84C;color:#0A1628;border-radius:8px;font-family:\'Barlow Condensed\',sans-serif;font-size:14px;font-weight:700;letter-spacing:.15em;text-transform:uppercase;text-decoration:none">Go to Dashboard</a>' +
            '<p style="color:#94A3B8;font-size:11px;line-height:1.5;margin:24px 0 0">Studio Gabochie &mdash; Accra, Ghana</p>' +
            '</td></tr></table></td></tr></table></body></html>';
          await fetch('https://api.brevo.com/v3/smtp/email', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'api-key': env.BREVO_API_KEY },
            body: JSON.stringify({
              sender: { name: 'Studio Gabochie', email: 'newsletter@gabochie.com' },
              to: [{ email: donor_email, name: upgEnrollment.student_name }],
              subject: 'Full Access Activated — ' + upgEnrollment.title,
              htmlContent: upgHtml
            })
          });
        }
      } catch (_e) {}
    }
  }

  // Handle membership subscription payments (tx_ref prefix: memb_)
  if (event === 'charge.completed' && tx_ref.startsWith('memb_')) {
    var membSub = await db.prepare('SELECT email, tier, amount FROM subscriptions WHERE tx_ref = ?').bind(tx_ref).first();
    if (membSub) {
      var membUser = await db.prepare('SELECT id, name FROM users WHERE email = ?').bind(membSub.email).first();
      if (membUser) {
        var membTier = membSub.tier === 'vip' ? 'vip' : 'premium';
        await db.prepare(
          "UPDATE users SET membership_tier = ?, membership_expires_at = datetime('now', '+1 month') WHERE id = ?"
        ).bind(membTier, membUser.id).run();
        await db.prepare(
          "UPDATE subscriptions SET status = 'active', amount = ? WHERE tx_ref = ?"
        ).bind(verifiedAmount, tx_ref).run();
        if (env.BREVO_API_KEY && donor_email) {
          try {
            var membHtml = '<!DOCTYPE html><html><head><meta charset="UTF-8"></head><body style="margin:0;padding:0;background:#F4F6FA;font-family:Georgia,serif">' +
              '<table width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:40px 16px">' +
              '<table width="520" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,.06)">' +
              '<tr><td style="background:#0A1628;padding:32px;text-align:center">' +
              '<h1 style="font-family:Georgia,serif;color:#C9A84C;font-size:24px;margin:0;letter-spacing:-.02em">Studio Gabochie</h1>' +
              '<p style="color:#6B7F9A;font-size:12px;margin:8px 0 0">' + (membTier === 'vip' ? 'VIP' : 'Premium') + ' Membership Active</p></td></tr>' +
              '<tr><td style="padding:32px">' +
              '<p style="color:#1E293B;font-size:15px;line-height:1.6;margin:0 0 20px">Dear ' + escapeHtml(membUser.name || donor_name) + ',</p>' +
              '<p style="color:#475569;font-size:14px;line-height:1.6;margin:0 0 24px">Your <strong style="color:#C9A84C">' + (membTier === 'vip' ? 'VIP' : 'Premium') + '</strong> membership is now active. Enjoy full access to all courses, resources, and features.</p>' +
              '<a href="https://studio.gabochie.com/member/" style="display:inline-block;padding:14px 32px;background:#C9A84C;color:#0A1628;border-radius:8px;font-family:\'Barlow Condensed\',sans-serif;font-size:14px;font-weight:700;letter-spacing:.15em;text-transform:uppercase;text-decoration:none">Go to Membership</a>' +
              '<p style="color:#94A3B8;font-size:11px;line-height:1.5;margin:24px 0 0">Studio Gabochie &mdash; Accra, Ghana</p>' +
              '</td></tr></table></td></tr></table></body></html>';
            await fetch('https://api.brevo.com/v3/smtp/email', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'api-key': env.BREVO_API_KEY },
              body: JSON.stringify({
                sender: { name: 'Studio Gabochie', email: 'newsletter@gabochie.com' },
                to: [{ email: donor_email, name: membUser.name || donor_name }],
                subject: 'Welcome to ' + (membTier === 'vip' ? 'VIP' : 'Premium') + ' Membership',
                htmlContent: membHtml
              })
            });
          } catch (_e) {}
        }
      }
    }
  }

  // Handle subscription payments (tx_ref prefix: sub_)
  if (event === 'charge.completed' && tx_ref.startsWith('sub_')) {
    const tier = data.plan ? (data.plan.name || '').toLowerCase().replace(/[^a-z]/g, '') : 'monthly';
    const subAmount = parseFloat(data.plan ? data.plan.amount : verifiedAmount) || 50;
    const subCurrency = data.plan ? (data.plan.currency || 'GHS') : verifiedCurrency;
    await db.prepare(
      `UPDATE subscriptions SET status = 'active', amount = ?, currency = ?, flw_subscription_id = ?, flw_plan_id = ?, next_billing = ? WHERE tx_ref = ?`
    ).bind(subAmount, subCurrency, '', '', '', tx_ref).run();
    const tierMap = { monthly: 'Monthly Supporter', annual: 'Annual Patron', founding: 'Founding Partner' };
    const tierName = tierMap[tier] || 'Supporter';
    if (donor_email && donor_email !== 'donor@anonymous.invalid' && env.BREVO_API_KEY) {
      try {
        const welcomeHtml = `<!DOCTYPE html><html><head><meta charset="UTF-8"></head><body style="margin:0;padding:0;background:#F4F6FA;font-family:Georgia,serif">
        <table width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:40px 16px">
        <table width="520" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,.06)">
        <tr><td style="background:#0A1628;padding:32px;text-align:center">
        <h1 style="font-family:Georgia,serif;color:#C9A84C;font-size:24px;margin:0;letter-spacing:-.02em">Studio Gabochie</h1>
        <p style="color:#6B7F9A;font-size:12px;margin:8px 0 0">Welcome, ${escapeHtml(tierName)}!</p>
        </td></tr>
        <tr><td style="padding:32px">
        <p style="color:#1E293B;font-size:15px;line-height:1.6;margin:0 0 20px">Dear ${escapeHtml(donor_name)},</p>
        <p style="color:#475569;font-size:14px;line-height:1.6;margin:0 0 24px">Thank you for becoming a <strong style="color:#C9A84C">${escapeHtml(tierName)}</strong>. Your support makes every book, video, and teaching possible.</p>
        <table width="100%" cellpadding="8" cellspacing="0" style="background:#F8FAFC;border-radius:8px;margin-bottom:24px">
        <tr><td style="color:#64748B;font-size:12px;padding:8px 16px">Plan</td><td style="color:#1E293B;font-size:13px;font-weight:600;text-align:right;padding:8px 16px">${escapeHtml(tierName)}</td></tr>
        <tr><td style="color:#64748B;font-size:12px;padding:8px 16px;border-top:1px solid #E2E8F0">Amount</td><td style="color:#C9A84C;font-size:15px;font-weight:700;text-align:right;padding:8px 16px;border-top:1px solid #E2E8F0">${escapeHtml(subCurrency)} ${escapeHtml(subAmount.toFixed(2))}</td></tr>
        <tr><td style="color:#64748B;font-size:12px;padding:8px 16px;border-top:1px solid #E2E8F0">Transaction</td><td style="color:#1E293B;font-size:12px;font-family:monospace;text-align:right;padding:8px 16px;border-top:1px solid #E2E8F0">${escapeHtml(tx_ref)}</td></tr>
        </table>
        <p style="color:#64748B;font-size:13px;line-height:1.6;margin:0 0 20px">What happens next?</p>
        <ul style="color:#475569;font-size:13px;line-height:1.7;padding-left:20px;margin:0 0 24px">
        <li>You will receive your supporter benefits within 24 hours</li>
        <li>Manage your membership anytime from your dashboard</li>
        <li>You can cancel or change your plan anytime by replying to this email</li>
        </ul>
        <p style="color:#94A3B8;font-size:11px;line-height:1.5;margin:0">Studio Gabochie &mdash; Accra, Ghana &bull; <a href="mailto:studio@gabochie.com" style="color:#C9A84C">studio@gabochie.com</a></p>
        </td></tr></table></td></tr></table></body></html>`;
        await fetch('https://api.brevo.com/v3/smtp/email', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'api-key': env.BREVO_API_KEY },
          body: JSON.stringify({
            sender: { name: 'Studio Gabochie', email: 'newsletter@gabochie.com' },
            to: [{ email: donor_email, name: donor_name }],
            subject: 'Welcome to the ' + tierName + ' Tier — Studio Gabochie',
            htmlContent: welcomeHtml
          })
        });
      } catch (_e) {}
    }
    try { await generateInvoice(env, 'subscription', 'subscriptions', { name: donor_name, email: donor_email, phone: donor_phone, amount: subAmount, currency: subCurrency, tx_ref: tx_ref, items: [{ description: tierName + ' Subscription', quantity: 1, unit_price: subAmount, total: subAmount }] }); } catch (_) {}
  }

  // Handle unified tier payments (tx_ref prefix: tier_)
  if (event === 'charge.completed' && tx_ref.startsWith('tier_')) {
    var tierSub = await db.prepare('SELECT email, tier, amount, name FROM subscriptions WHERE tx_ref = ?').bind(tx_ref).first();
    if (tierSub) {
      var tierSlug = tierSub.tier;
      var tierUser = await db.prepare('SELECT id, name FROM users WHERE email = ?').bind(tierSub.email).first();
      var membershipMap = { supporter: 'supporter', scholar: 'premium', patron: 'vip', founding: 'founding' };
      var newTier = membershipMap[tierSlug] || 'free';
      var tierNames = { supporter: 'Supporter', scholar: 'Scholar', patron: 'Patron', founding: 'Founding Partner' };
      var displayName = tierNames[tierSlug] || 'Supporter';
      var expiresAt = tierSlug === 'founding' || tierSlug === 'supporter' ? "datetime('now', '+1 year')" : "datetime('now', '+1 month')";
      if (tierUser && newTier !== 'free' && newTier !== 'supporter') {
        await db.prepare("UPDATE users SET membership_tier = ?, membership_expires_at = " + expiresAt + " WHERE id = ?").bind(newTier, tierUser.id).run();
      }
      await db.prepare("UPDATE subscriptions SET status = 'active', amount = ? WHERE tx_ref = ?").bind(verifiedAmount, tx_ref).run();
      if (env.BREVO_API_KEY && donor_email && donor_email !== 'donor@anonymous.invalid') {
        try {
          var tierHtml = '<!DOCTYPE html><html><head><meta charset="UTF-8"></head><body style="margin:0;padding:0;background:#F4F6FA;font-family:Georgia,serif">' +
            '<table width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:40px 16px">' +
            '<table width="520" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,.06)">' +
            '<tr><td style="background:#0A1628;padding:32px;text-align:center">' +
            '<h1 style="font-family:Georgia,serif;color:#C9A84C;font-size:24px;margin:0;letter-spacing:-.02em">Studio Gabochie</h1>' +
            '<p style="color:#6B7F9A;font-size:12px;margin:8px 0 0">' + escapeHtml(displayName) + ' Tier Active</p></td></tr>' +
            '<tr><td style="padding:32px">' +
            '<p style="color:#1E293B;font-size:15px;line-height:1.6;margin:0 0 20px">Dear ' + escapeHtml(tierUser ? tierUser.name : (tierSub.name || donor_name)) + ',</p>' +
            '<p style="color:#475569;font-size:14px;line-height:1.6;margin:0 0 24px">Your <strong style="color:#C9A84C">' + escapeHtml(displayName) + '</strong> tier is now active. Thank you for supporting the mission.</p>' +
            '<a href="https://studio.gabochie.com/member/" style="display:inline-block;padding:14px 32px;background:#C9A84C;color:#0A1628;border-radius:8px;font-family:\'Barlow Condensed\',sans-serif;font-size:14px;font-weight:700;letter-spacing:.15em;text-transform:uppercase;text-decoration:none">Go to Membership</a>' +
            '<p style="color:#94A3B8;font-size:11px;line-height:1.5;margin:24px 0 0">Studio Gabochie &mdash; Accra, Ghana</p>' +
            '</td></tr></table></td></tr></table></body></html>';
          await fetch('https://api.brevo.com/v3/smtp/email', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'api-key': env.BREVO_API_KEY },
            body: JSON.stringify({
              sender: { name: 'Studio Gabochie', email: 'newsletter@gabochie.com' },
              to: [{ email: donor_email, name: tierUser ? tierUser.name : (tierSub.name || donor_name) }],
              subject: 'Welcome to the ' + displayName + ' Tier — Studio Gabochie',
              htmlContent: tierHtml
            })
          });
        } catch (_e) {}
      }
      try { await generateInvoice(env, 'tier', 'subscriptions', { name: donor_name, email: donor_email, phone: donor_phone, amount: verifiedAmount, currency: verifiedCurrency, tx_ref: tx_ref, items: [{ description: displayName + ' Tier', quantity: 1, unit_price: verifiedAmount, total: verifiedAmount }] }); } catch (_) {}
    }
  }

  // Handle store purchases (art, merch, music)
  if (event === 'charge.completed' && tx_ref.startsWith('store_')) {
    var storeItemType = '';
    var storeItemName = '';
    try {
      var parts = tx_ref.split('_');
      storeItemType = parts.length > 1 ? parts[1] : '';
    } catch (_e) {}
    var orderRec = null;
    try {
      orderRec = await db.prepare('SELECT * FROM store_orders WHERE tx_ref = ?').bind(tx_ref).first();
    } catch (_e) {}
    if (orderRec) {
      await db.prepare(
        `UPDATE store_orders SET status = 'completed', customer_name = COALESCE(NULLIF(customer_name, ''), ?), customer_email = COALESCE(NULLIF(customer_email, ''), ?) WHERE tx_ref = ?`
      ).bind(donor_name, donor_email, tx_ref).run();
    } else {
      await db.prepare(
        `INSERT INTO store_orders (tx_ref, item_type, item_name, amount, currency, customer_name, customer_email, status, flw_id) VALUES (?, ?, ?, ?, ?, ?, ?, 'completed', ?)`
      ).bind(tx_ref, storeItemType, storeItemName, verifiedAmount, verifiedCurrency, donor_name, donor_email, flw_id).run();
    }
    // Decrement inventory for confirmed merch purchases
    try {
      var invItemType = orderRec ? orderRec.item_type : storeItemType;
      var invVariant = orderRec ? orderRec.item_variant : '';
      var invItemName = orderRec ? orderRec.item_name : storeItemName;
      if (invItemType === 'merch' && invVariant) {
        var slugMap = { 'School of Creativity T-Shirt': 'soc-tshirt', 'Nation Builder Tee': 'nation-builder-tee', 'Studio Logo Hoodie': 'studio-hoodie', 'Wisdom Collection Cap': 'wisdom-cap' };
        var invSlug = (orderRec && orderRec.product_slug) || slugMap[invItemName] || '';
        if (invSlug) {
          await db.prepare("UPDATE inventory SET quantity = MAX(quantity - 1, 0), updated_at = datetime('now') WHERE product_slug = ? AND size = ? AND quantity > 0").bind(invSlug, invVariant).run();
        }
      }
    } catch (_e) {}
    if (donor_email && donor_email !== 'donor@anonymous.invalid' && env.BREVO_API_KEY) {
      try {
        var sName = orderRec ? orderRec.item_name : storeItemName;
        var sVariant = orderRec ? orderRec.item_variant : '';
        let displayName = sName || 'Item';
        if (sVariant) { displayName = displayName + ' (' + sVariant + ')'; }
        var shipCity = orderRec ? orderRec.shipping_city : '';
        var shipRegion = orderRec ? orderRec.shipping_region : '';
        var isPhysical = shipCity || shipRegion;
        var deliverySection = isPhysical
          ? '<p style="color:#1E293B;font-size:14px;line-height:1.6;margin:0 0 8px">We\'ll ship your order to <strong style="color:#C9A84C">' + escapeHtml(shipCity) + ', ' + escapeHtml(shipRegion) + '</strong>.</p>' +
            '<p style="color:#64748B;font-size:12px;line-height:1.6;margin:0">You\'ll receive a tracking update once dispatched. Delivery typically takes 1-3 business days within Accra, 3-7 days upcountry.</p>'
          : '<a href="https://studio.gabochie.com/store/download?tx_ref=' + escapeHtml(encodeURIComponent(tx_ref)) + '" style="display:inline-block;padding:14px 32px;background:#C9A84C;color:#0A1628;border-radius:8px;font-family:\'Barlow Condensed\',sans-serif;font-size:14px;font-weight:700;letter-spacing:.15em;text-transform:uppercase;text-decoration:none;margin-bottom:16px">Download Your Purchase</a>' +
            '<p style="color:#64748B;font-size:12px;line-height:1.6;margin:0">Your download link is unique to this purchase. Do not share it.</p>';
        var receiptHtml = '<!DOCTYPE html><html><head><meta charset="UTF-8"></head><body style="margin:0;padding:0;background:#F4F6FA;font-family:Georgia,serif">' +
          '<table width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:40px 16px">' +
          '<table width="520" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,.06)">' +
          '<tr><td style="background:#0A1628;padding:32px;text-align:center">' +
          '<h1 style="font-family:Georgia,serif;color:#C9A84C;font-size:24px;margin:0;letter-spacing:-.02em">Studio Gabochie</h1>' +
          '<p style="color:#6B7F9A;font-size:13px;margin:8px 0 0">Thank You for Your Purchase</p></td></tr>' +
          '<tr><td style="padding:32px">' +
          '<p style="color:#1E293B;font-size:15px;line-height:1.6;margin:0 0 20px">Dear ' + escapeHtml(donor_name) + ',</p>' +
          '<p style="color:#475569;font-size:14px;line-height:1.6;margin:0 0 24px">Thank you for purchasing <strong style="color:#C9A84C">' + escapeHtml(displayName) + '</strong>. Your payment of <strong style="color:#C9A84C">' + escapeHtml(verifiedCurrency) + ' ' + escapeHtml(verifiedAmount.toFixed(2)) + '</strong> has been confirmed.</p>' +
          '<table width="100%" cellpadding="8" cellspacing="0" style="background:#F8FAFC;border-radius:8px;margin-bottom:24px">' +
          '<tr><td style="color:#64748B;font-size:12px;padding:8px 16px">Item</td><td style="color:#1E293B;font-size:13px;font-weight:600;text-align:right;padding:8px 16px">' + escapeHtml(displayName) + '</td></tr>' +
          '<tr><td style="color:#64748B;font-size:12px;padding:8px 16px;border-top:1px solid #E2E8F0">Transaction</td><td style="color:#1E293B;font-size:13px;font-family:monospace;text-align:right;padding:8px 16px;border-top:1px solid #E2E8F0">' + escapeHtml(tx_ref) + '</td></tr>' +
          '<tr><td style="color:#64748B;font-size:12px;padding:8px 16px;border-top:1px solid #E2E8F0">Amount</td><td style="color:#C9A84C;font-size:15px;font-weight:700;text-align:right;padding:8px 16px;border-top:1px solid #E2E8F0">' + escapeHtml(verifiedCurrency) + ' ' + escapeHtml(verifiedAmount.toFixed(2)) + '</td></tr>' +
          '</table>' +
          deliverySection +
          '</td></tr></table></td></tr></table></body></html>';
        await fetch('https://api.brevo.com/v3/smtp/email', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'api-key': env.BREVO_API_KEY },
          body: JSON.stringify({
            sender: { name: 'Studio Gabochie', email: 'newsletter@gabochie.com' },
            to: [{ email: donor_email, name: donor_name }],
            subject: 'Purchase Confirmed — Studio Gabochie',
            htmlContent: receiptHtml
          })
        });
      } catch (_e) {}
    }
    try { await generateInvoice(env, 'store', 'store_orders', { name: donor_name, email: donor_email, phone: donor_phone, amount: verifiedAmount, currency: verifiedCurrency, tx_ref: tx_ref, items: [{ description: displayName || 'Store Purchase', quantity: 1, unit_price: verifiedAmount, total: verifiedAmount }] }); } catch (_) {}
  }

  // Send receipt email via Brevo for successful donations
  if (isDonationRef && event === 'charge.completed' && verifiedStatus === 'successful' && donor_email && donor_email !== 'donor@anonymous.invalid' && env.BREVO_API_KEY) {
    var invNum = '';
    if (isDonationRef) {
      try { invNum = await generateInvoice(env, 'donation', 'donations', { name: donor_name, email: donor_email, phone: donor_phone, amount: verifiedAmount, currency: verifiedCurrency, tx_ref: tx_ref, items: [{ description: 'Donation', quantity: 1, unit_price: verifiedAmount, total: verifiedAmount }] }); } catch (_) {}
    }
    try {
      const dateStr = new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
      const invoiceUrl = invNum ? await invoicePublicLink(env, invNum) : '';
      const invLink = invoiceUrl ? '<p style="margin:12px 0 0"><a href="' + escapeHtml(invoiceUrl) + '" style="color:#C9A84C;text-decoration:underline;font-size:13px">View Invoice &rsaquo;</a></p>' : '';
      const receiptHtml = `<!DOCTYPE html><html><head><meta charset="UTF-8"></head><body style="margin:0;padding:0;background:#F4F6FA;font-family:Georgia,serif">
      <table width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:40px 16px">
      <table width="520" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,.06)">
      <tr><td style="background:#0A1628;padding:32px;text-align:center">
      <h1 style="font-family:Georgia,serif;color:#C9A84C;font-size:24px;margin:0;letter-spacing:-.02em">Studio Gabochie</h1>
      <p style="color:#6B7F9A;font-size:12px;margin:8px 0 0">Donation Receipt</p>
      </td></tr>
      <tr><td style="padding:32px">
      <p style="color:#1E293B;font-size:15px;line-height:1.6;margin:0 0 20px">Dear ${escapeHtml(donor_name)},</p>
      <p style="color:#475569;font-size:14px;line-height:1.6;margin:0 0 24px">Thank you for your generous gift of <strong style="color:#C9A84C">${escapeHtml(verifiedCurrency)} ${escapeHtml(verifiedAmount.toFixed(2))}</strong>. Your support makes every book, video, and teaching possible.</p>
      <table width="100%" cellpadding="8" cellspacing="0" style="background:#F8FAFC;border-radius:8px;margin-bottom:24px">
      <tr><td style="color:#64748B;font-size:12px;padding:8px 16px">Receipt No.</td><td style="color:#1E293B;font-size:13px;font-weight:600;font-family:monospace;text-align:right;padding:8px 16px">${escapeHtml(tx_ref)}</td></tr>
      <tr><td style="color:#64748B;font-size:12px;padding:8px 16px;border-top:1px solid #E2E8F0">Date</td><td style="color:#1E293B;font-size:13px;text-align:right;padding:8px 16px;border-top:1px solid #E2E8F0">${escapeHtml(dateStr)}</td></tr>
      <tr><td style="color:#64748B;font-size:12px;padding:8px 16px;border-top:1px solid #E2E8F0">Amount</td><td style="color:#C9A84C;font-size:15px;font-weight:700;text-align:right;padding:8px 16px;border-top:1px solid #E2E8F0">${escapeHtml(verifiedCurrency)} ${escapeHtml(verifiedAmount.toFixed(2))}</td></tr>
      ${donor_phone ? `<tr><td style="color:#64748B;font-size:12px;padding:8px 16px;border-top:1px solid #E2E8F0">Phone</td><td style="color:#1E293B;font-size:13px;text-align:right;padding:8px 16px;border-top:1px solid #E2E8F0">${escapeHtml(donor_phone)}</td></tr>` : ''}
      <tr><td style="color:#64748B;font-size:12px;padding:8px 16px;border-top:1px solid #E2E8F0">Status</td><td style="color:#22C55E;font-size:13px;text-align:right;padding:8px 16px;border-top:1px solid #E2E8F0">Confirmed</td></tr>
      </table>
      <p style="color:#64748B;font-size:12px;line-height:1.6;margin:0 0 6px">This receipt was issued automatically. Keep it for your records.</p>
      ${invLink}
      <p style="color:#94A3B8;font-size:11px;line-height:1.5;margin:0">Studio Gabochie &mdash; Accra, Ghana &bull; <a href="mailto:studio@gabochie.com" style="color:#C9A84C">studio@gabochie.com</a></p>
      </td></tr></table></td></tr></table></body></html>`;

      await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'api-key': env.BREVO_API_KEY },
        body: JSON.stringify({
          sender: { name: 'Studio Gabochie', email: 'newsletter@gabochie.com' },
          to: [{ email: donor_email, name: donor_name }],
          subject: 'Your Donation Receipt — Studio Gabochie',
          htmlContent: receiptHtml
        })
      });
      try {
        await queueEmail(env, donor_email, donor_name, 'Your Impact in Action', donationImpactFollowup(donor_name), 'donation_impact', daysFromNow(3));
      } catch (_e2) {}
    } catch (_e) {}
  }

  // Generate invoice for enrollment upgrades
  if (event === 'charge.completed' && tx_ref.startsWith('upgrade_')) {
    try { await generateInvoice(env, 'enrollment', 'enrollments', { name: donor_name, email: donor_email, phone: donor_phone, amount: verifiedAmount, currency: verifiedCurrency, tx_ref: tx_ref, items: [{ description: 'Program Enrollment Upgrade', quantity: 1, unit_price: verifiedAmount, total: verifiedAmount }] }); } catch (_) {}
  }
}
