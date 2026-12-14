import {
  renderContactLeadReplyEmail,
  type ContactLeadReplyEmailVariables,
} from './contact-lead-reply.template.js';
import {
  renderInvitationEmail,
  type InvitationEmailVariables,
} from './invitation.template.js';
import {
  renderResetPasswordEmail,
  type ResetPasswordEmailVariables,
} from './reset-password.template.js';

export const EMAIL_TEMPLATES = {
  TENANT_INVITATION: 'TENANT_INVITATION',
  RESET_PASSWORD: 'RESET_PASSWORD',
  CONTACT_LEAD_REPLY: 'CONTACT_LEAD_REPLY',
} as const;

export type EmailTemplateKey =
  (typeof EMAIL_TEMPLATES)[keyof typeof EMAIL_TEMPLATES];

export const EMAIL_TEMPLATE_KEYS = Object.values(EMAIL_TEMPLATES) as [
  EmailTemplateKey,
  ...EmailTemplateKey[],
];

export interface EmailTemplateVariablesMap {
  [EMAIL_TEMPLATES.TENANT_INVITATION]: InvitationEmailVariables;
  [EMAIL_TEMPLATES.RESET_PASSWORD]: ResetPasswordEmailVariables;
  [EMAIL_TEMPLATES.CONTACT_LEAD_REPLY]: ContactLeadReplyEmailVariables;
}

type TemplateRenderer<K extends EmailTemplateKey> = (
  toEmail: string,
  variables: EmailTemplateVariablesMap[K],
) => { subject: string; html: string };

const TEMPLATE_RENDERERS: {
  [K in EmailTemplateKey]: TemplateRenderer<K>;
} = {
  [EMAIL_TEMPLATES.TENANT_INVITATION]: renderInvitationEmail,
  [EMAIL_TEMPLATES.RESET_PASSWORD]: renderResetPasswordEmail,
  [EMAIL_TEMPLATES.CONTACT_LEAD_REPLY]: renderContactLeadReplyEmail,
};

/**
 * Renders the subject and HTML body for a registered transactional email template.
 */
export function renderEmailTemplate<K extends EmailTemplateKey>(
  template: K,
  toEmail: string,
  variables: EmailTemplateVariablesMap[K],
): { subject: string; html: string } {
  const renderer = TEMPLATE_RENDERERS[template] as TemplateRenderer<K>;
  return renderer(toEmail, variables);
}

export type {
  ContactLeadReplyEmailVariables,
  InvitationEmailVariables,
  ResetPasswordEmailVariables,
};
