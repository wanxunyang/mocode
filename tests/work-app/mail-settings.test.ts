import test from 'node:test';
import assert from 'node:assert/strict';
import {
  defaultMailSettings,
  guessMailHosts,
  isMailSettingsConfigured,
  mailSettingsPatch,
  parseMailSettings,
} from '../../packages/work-app/src/mail-settings.js';

test('parseMailSettings: 缺省字段回落默认端口/SSL/启用，收件人默认取账号', () => {
  const view = parseMailSettings({ MOCODE_MAIL_USER: 'a@qq.com', MOCODE_SMTP_HOST: 'smtp.qq.com' });
  assert.equal(view.user, 'a@qq.com');
  assert.equal(view.to, 'a@qq.com');
  assert.equal(view.smtpPort, 465);
  assert.equal(view.imapPort, 993);
  assert.equal(view.smtpSecure, true);
  assert.equal(view.imapSecure, true);
  assert.equal(view.enabled, true);
  assert.equal(view.pass, '');
});

test('parseMailSettings: 显式关闭与非默认端口保留', () => {
  const view = parseMailSettings({
    MOCODE_MAIL_ENABLED: 'false',
    MOCODE_SMTP_PORT: '587',
    MOCODE_SMTP_SECURE: 'false',
    MOCODE_MAIL_TO: 'b@163.com',
  });
  assert.equal(view.enabled, false);
  assert.equal(view.smtpPort, 587);
  assert.equal(view.smtpSecure, false);
  assert.equal(view.to, 'b@163.com');
  // 非法端口回落默认
  assert.equal(parseMailSettings({ MOCODE_SMTP_PORT: 'abc' }).smtpPort, 465);
});

test('mailSettingsPatch: 空值写 null（删键），启用态写 null 表示不写 false', () => {
  const patch = mailSettingsPatch(
    { user: ' a@qq.com ', pass: '', to: '', smtpHost: 'smtp.qq.com', imapHost: 'imap.qq.com' },
    defaultMailSettings(),
  );
  assert.equal(patch.MOCODE_MAIL_USER, 'a@qq.com');
  assert.equal(patch.MOCODE_MAIL_PASS, null);
  assert.equal(patch.MOCODE_MAIL_TO, null);
  assert.equal(patch.MOCODE_MAIL_ENABLED, null);
  assert.equal(patch.MOCODE_SMTP_HOST, 'smtp.qq.com');
  assert.equal(patch.MOCODE_SMTP_PORT, '465');
  const disabled = mailSettingsPatch({ enabled: false }, parseMailSettings(patch as Record<string, string>));
  assert.equal(disabled.MOCODE_MAIL_ENABLED, 'false');
});

test('isMailSettingsConfigured 与 guessMailHosts', () => {
  assert.equal(isMailSettingsConfigured({ user: 'a@qq.com', pass: '', smtpHost: 's', imapHost: 'i' }), false);
  assert.equal(isMailSettingsConfigured({ user: 'a@qq.com', pass: 'p', smtpHost: 's', imapHost: 'i' }), true);
  assert.deepEqual(guessMailHosts('me@qq.com'), { smtp: 'smtp.qq.com', imap: 'imap.qq.com' });
  assert.equal(guessMailHosts('me@unknown.tld'), undefined);
});
