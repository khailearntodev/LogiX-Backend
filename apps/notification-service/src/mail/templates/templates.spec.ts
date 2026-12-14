import { BadRequestException } from '@nestjs/common';
import { validateTemplateVariables } from '../mail.schemas.js';
import {
  EMAIL_TEMPLATES,
  renderEmailTemplate,
} from './index.js';

describe('Mail templates & validation', () => {
  it('renders TENANT_INVITATION with subject, logo cid, CTA link, and escaped HTML', () => {
    const rendered = renderEmailTemplate(
      EMAIL_TEMPLATES.TENANT_INVITATION,
      'invitee@logix.test',
      {
        inviterName: 'Admin <script>alert(1)</script>',
        tenantName: 'Kho <b>Sài Gòn</b>',
        roles: [{ name: 'Điều phối & Kho', code: 'DISPATCHER' }],
        inviteLink: 'https://app.logix.vn/invite?token=abc-123',
      },
    );

    expect(rendered.subject).toBe('[LogiX] Lời mời tham gia tổ chức Kho <b>Sài Gòn</b>');
    expect(rendered.html).toContain('cid:logix-logo');
    expect(rendered.html).toContain('https://app.logix.vn/invite?token=abc-123');
    expect(rendered.html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(rendered.html).not.toContain('<script>alert(1)</script>');
  });

  it('renders RESET_PASSWORD with recipient email, 15-minute notice, and escaped resetLink', () => {
    const rendered = renderEmailTemplate(
      EMAIL_TEMPLATES.RESET_PASSWORD,
      'user@logix.test',
      {
        displayName: 'Nguyễn Văn A',
        resetLink: 'https://app.logix.vn/reset-password?token=tok123&email=user%40logix.test',
      },
    );

    expect(rendered.subject).toBe('[LogiX] Yêu cầu khôi phục mật khẩu tài khoản');
    expect(rendered.html).toContain('cid:logix-logo');
    expect(rendered.html).toContain('user@logix.test');
    expect(rendered.html).toContain('15 phút');
    expect(rendered.html).toContain(
      'https://app.logix.vn/reset-password?token=tok123&amp;email=user%40logix.test',
    );
  });

  it('renders CONTACT_LEAD_REPLY with escaped HTML and newline conversion', () => {
    const rendered = renderEmailTemplate(
      EMAIL_TEMPLATES.CONTACT_LEAD_REPLY,
      'lead@company.vn',
      {
        recipientName: 'Trần B <img src=x onerror=alert(1)>',
        companyName: 'Công ty Logistics & Vận tải',
        subject: 'Phản hồi lịch demo',
        message: 'Dòng 1\nDòng 2 <b>test</b>',
      },
    );

    expect(rendered.subject).toBe('Phản hồi lịch demo');
    expect(rendered.html).toContain('cid:logix-logo');
    expect(rendered.html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(rendered.html).toContain('Dòng 1<br />Dòng 2 &lt;b&gt;test&lt;/b&gt;');
    expect(rendered.html).not.toContain('<img src=x');
  });

  it('validates strict template variables and rejects extra fields or javascript: URLs', () => {
    const valid = validateTemplateVariables(EMAIL_TEMPLATES.RESET_PASSWORD, {
      displayName: 'User',
      resetLink: 'https://app.logix.vn/reset-password?token=abc',
      expiresAt: '2026-12-13T23:59:59.000Z',
    });
    expect(valid.displayName).toBe('User');

    expect(() =>
      validateTemplateVariables(EMAIL_TEMPLATES.RESET_PASSWORD, {
        displayName: 'User',
        resetLink: 'javascript:alert(1)',
      }),
    ).toThrow(BadRequestException);

    expect(() =>
      validateTemplateVariables(EMAIL_TEMPLATES.CONTACT_LEAD_REPLY, {
        recipientName: 'Lead',
        companyName: 'Company',
        subject: 'Hi',
        message: 'Body',
        extraField: 'not-allowed',
      }),
    ).toThrow(BadRequestException);

    expect(() =>
      validateTemplateVariables(EMAIL_TEMPLATES.TENANT_INVITATION, {
        inviterName: 'Admin',
        tenantName: 'Tenant',
      }),
    ).toThrow(BadRequestException);
  });
});
