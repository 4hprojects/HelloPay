// Runs once, when the database volume is new. Each part gets only the access it needs.
/* global db */
const database = process.env.DATABASE;
const admin = db.getSiblingDB('admin');
admin.createUser({ user: 'hellopay_app', pwd: process.env.APP_DB_PASSWORD, roles: [{ role: 'readWrite', db: database }] });
// The backup job reads everything and adds one record about its own result.
admin.createRole({ role: 'recordBackup', privileges: [{ resource: { db: '', collection: 'operation_records' }, actions: ['insert'] }], roles: [] });
admin.createUser({ user: 'hellopay_backup', pwd: process.env.BACKUP_DB_PASSWORD, roles: [{ role: 'read', db: database }, 'recordBackup'] });
