# Operations

How to run HelloPay day to day, and what to do when something breaks. Commands here are for the local sandbox. For the staging server, use the matching `scripts/staging.sh` commands in DEPLOYMENT.md.

## Every day
1. Open **System health**. Handle urgent alerts first.
2. Work through the **Verification queue**. Compare each receipt with money in the bank app.
3. In **Bank limits**, record every new credit and transfer, then check each bank's total. A bank closes to new checkouts 24 hours after its last check.
4. Explain bank credits marked "Not sure yet". One may belong to a customer who is still waiting.
5. Make a backup: `npm run db:backup`.

## Every month
1. On the first day, check each bank up to 11:59 PM on the last day of the old month. Then check the new month.
2. Open **Reports** for the old month. Compare the money in and out with each bank statement.
3. On **Reports**, open **Month end** and close the month. HelloPay keeps a fixed copy of its totals.
4. Download the payments, refunds and bank files and keep them with your accounting records.
5. Run `npm run db:rehearse`, and look at who has an admin account on the Staff page. Turn off accounts that nobody needs.

Reports read the live records. If a bank entry of a closed month is added or removed later, Month end shows "Changed after closing" and lists the entry. Check that bank again up to the end of the month, then close the month again with a reason. The earlier copies stay.

A credit that is typed in late, for a time that was already checked, closes that bank to new checkouts until its total is checked again.

## What is watched
Checks run once a minute in the web server and in the notification worker, so one of them can report the other.

| Watched | Alert when |
|---|---|
| Receipt and notification workers | no sign of life for 2 minutes |
| Receipts, project updates, emails | waiting over 5 minutes, failed, or paused by a limit |
| Verification queue, unexplained credits | waiting over a day |
| Each bank | check overdue, 75, 80, 90, 95 and 100 percent used, over the limit, or numbers that do not match the entries |
| Backup and restore test | older than 26 hours, older than 31 days or failed |
| Off-site backup copy, when set up | failed, or older than 26 hours |
| Financial records | any disagreement, checked every 6 hours |
| Server | under 10 percent disk free, under 5 percent memory free, or overloaded for 15 minutes |

New alerts marked urgent or "needs attention" also go by email to every Super Admin, at most 10 emails a day so customers keep the rest of the quota. Emails go to the pretend sender for now.

**What this cannot see:** if the whole machine or MongoDB is down, nothing here can tell you. If the notification worker is stopped, its alert shows on the page but the email waits. Before live use, an outside service must watch `/readyz`.

## Backups
`npm run db:backup` writes an encrypted copy of the local database and the proof images to `backups/`. It refuses when `MONGODB_URI` names another database, because it would then save the wrong data.

- Keep `BACKUP_PASSPHRASE`, `ENCRYPTION_KEY` and, once it is set, `HASH_KEY` somewhere other than this machine. Without both, a backup is useless.
- Staging does the next two points by itself, see DEPLOYMENT.md.
- Copy the backups to another machine. That is not automatic, and old backups are never deleted.
- Nothing runs backups by itself yet. Example for cron, every day at 02:00: `0 2 * * * cd /path/to/HelloPay && npm run db:backup`

`npm run db:check` proves that the financial records and proof images agree. It only reads.

## Replacing the encryption key
Do this when `ENCRYPTION_KEY` may have leaked, or when somebody who knew it leaves. On staging:

1. `bash scripts/staging.sh key-new` writes a new key and keeps the old one for reading. Save the new key away from the machine.
2. `bash scripts/staging.sh up` starts every service with both keys.
3. `bash scripts/staging.sh rekey` makes a backup, then closes all data and proof images again with the new key. It can be run again if it stops. It must end with `PASSED: no stored value needs an old key`.
4. Save the old key with the date, away from the machine. **Backups made before step 3 need it.** To restore one, put the old key in `STAGING_ENCRYPTION_KEYS_OLD` first.
5. Empty `STAGING_ENCRYPTION_KEYS_OLD` in `.env.staging` and run `up` again.

Never change or remove `STAGING_HASH_KEY`. With another value, HelloPay no longer finds receipts and references that were used before.

This does not replace secrets that somebody may already have read with the old key. After a leak, also replace project keys and signing secrets, reset the authenticators on the Staff page, and change `STAGING_SESSION_SECRET`.

## Restoring
Target: lose at most 24 hours of data, and be back within 4 hours. Both are provisional.

1. Stop the web server and both workers of the original system. Keep its data.
2. `npm run db:restore -- backups/<file>.archive.gz.enc hellopay_dev <new_database>`
3. Set `MONGODB_URI` and `EVIDENCE_DIR` to the restored copy. Start the web server.
4. The copy is on hold: it sends no updates or emails, and every bank is closed.
5. Compare with the bank and with each project. Payments, proofs and approvals newer than the backup are missing here, but a project may already have delivered the order.
6. Record the missing bank entries and check each bank's total. That opens the bank again.
7. On **System health**, write what you checked and turn sending on. Then start the workers.

Never remove the hold directly in the database.
