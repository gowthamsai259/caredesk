import { ConflictException, Injectable, InternalServerErrorException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

export const AGENT_PROMPT_KEYS = ['supervisor'] as const;
export type AgentPromptKey = (typeof AGENT_PROMPT_KEYS)[number];
export type AgentPromptSettings = { decisionContract?: string };

@Injectable()
export class AgentPromptService {
  private databaseClient: SupabaseClient | null = null;

  constructor(private readonly config: ConfigService) {}

  async listForParent(parentAccountId: string) {
    const db = this.client();
    const [{ data: defaults, error: defaultsError }, { data: overrides, error: overridesError }, { data: allowlist, error: allowlistError }] = await Promise.all([
      db.from('agent_prompt_defaults').select('agent_key, label, prompt, settings, updated_at').order('label'),
      db.from('agent_prompt_overrides').select('agent_key, prompt, updated_at').eq('parent_account_id', parentAccountId),
      db.from('agent_prompt_allowlist').select('id, patient_email, created_at').eq('parent_account_id', parentAccountId).order('created_at', { ascending: false }),
    ]);
    if (defaultsError || overridesError || allowlistError) {
      throw new ServiceUnavailableException('Prompt storage is not ready. Apply prompts.sql and try again.');
    }
    const overrideByKey = new Map((overrides ?? []).map((item) => [item.agent_key, item]));
    const agentOrder = new Map(AGENT_PROMPT_KEYS.map((key, index) => [key, index]));
    return {
        agents: [...(defaults ?? [])].filter((item) => AGENT_PROMPT_KEYS.includes(item.agent_key as AgentPromptKey)).sort((a, b) => (agentOrder.get(a.agent_key as AgentPromptKey) ?? 99) - (agentOrder.get(b.agent_key as AgentPromptKey) ?? 99)).map((item) => ({
        key: item.agent_key,
        label: item.label,
        defaultPrompt: item.prompt,
        customPrompt: overrideByKey.get(item.agent_key)?.prompt ?? null,
        settings: item.settings ?? {},
        updatedAt: item.updated_at,
      })),
      allowlist: allowlist ?? [],
    };
  }

  async resolve(agentKey: AgentPromptKey, userId: string) {
    const db = this.client();
    const { data: defaults, error: defaultError } = await db.from('agent_prompt_defaults')
      .select('prompt, settings').eq('agent_key', agentKey).maybeSingle();
    if (defaultError) throw new InternalServerErrorException('Could not load the agent default prompt.');
    if (!defaults) throw new ServiceUnavailableException('Prompt storage is not ready. Apply prompts.sql and try again.');

    const { data: account, error: accountError } = await db.from('app_users').select('email').eq('id', userId).maybeSingle();
    if (accountError || !account) throw new InternalServerErrorException('Could not load the patient account for prompt selection.');
    const normalizedEmail = account.email.trim().toLowerCase();
    const { data: membership, error: membershipError } = await db.from('agent_prompt_allowlist')
      .select('parent_account_id').eq('patient_email', normalizedEmail).maybeSingle();
    if (membershipError) throw new InternalServerErrorException('Could not check the account prompt allowlist.');

    // A whitelisted patient inherits the parent account override. An account
    // without a parent relationship uses its own optional override, then the default.
    const promptOwnerId = membership?.parent_account_id ?? userId;
    const { data: custom, error: customError } = await db.from('agent_prompt_overrides')
      .select('prompt').eq('parent_account_id', promptOwnerId).eq('agent_key', agentKey).maybeSingle();
    if (customError) throw new InternalServerErrorException('Could not load the account prompt override.');
    return { prompt: custom?.prompt ?? defaults.prompt, settings: (defaults.settings ?? {}) as AgentPromptSettings, source: custom ? 'customized' : 'default' };
  }

  async saveDefault(agentKey: AgentPromptKey, prompt: string) {
    const { error } = await this.client().from('agent_prompt_defaults')
      .update({ prompt: prompt.trim(), updated_at: new Date().toISOString() }).eq('agent_key', agentKey);
    if (error) throw new InternalServerErrorException('Could not save the default agent prompt.');
    return { ok: true };
  }

  async saveCustom(parentAccountId: string, agentKey: AgentPromptKey, prompt: string) {
    const { error } = await this.client().from('agent_prompt_overrides').upsert({
      parent_account_id: parentAccountId,
      agent_key: agentKey,
      prompt: prompt.trim(),
      updated_at: new Date().toISOString(),
    }, { onConflict: 'parent_account_id,agent_key' });
    if (error) throw new InternalServerErrorException('Could not save the customized agent prompt.');
    return { ok: true };
  }

  async addAllowlist(parentAccountId: string, email: string) {
    const normalizedEmail = email.trim().toLowerCase();
    const { data: parent, error: parentError } = await this.client().from('app_users').select('email').eq('id', parentAccountId).maybeSingle();
    if (parentError || !parent) throw new InternalServerErrorException('Could not verify the parent account.');
    if (parent.email.trim().toLowerCase() === normalizedEmail) throw new ConflictException('The parent account email is already covered by its own settings.');
    const { data, error } = await this.client().from('agent_prompt_allowlist')
      .insert({ parent_account_id: parentAccountId, patient_email: normalizedEmail })
      .select('id, patient_email, created_at').single();
    if (error?.code === '23505') throw new ConflictException('That email is already on an account allowlist.');
    if (error || !data) throw new InternalServerErrorException('Could not add the email to the allowlist.');
    return data;
  }

  async removeAllowlist(parentAccountId: string, id: string) {
    const { data, error } = await this.client().from('agent_prompt_allowlist')
      .delete().eq('id', id).eq('parent_account_id', parentAccountId).select('id').maybeSingle();
    if (error) throw new InternalServerErrorException('Could not remove the allowlisted email.');
    if (!data) throw new NotFoundException('Allowlisted email not found.');
    return { ok: true };
  }

  private client() {
    if (this.databaseClient) return this.databaseClient;
    const url = this.config.get<string>('SUPABASE_URL');
    const serviceRoleKey = this.config.get<string>('SUPABASE_SERVICE_ROLE_KEY');
    if (!url || !serviceRoleKey) throw new ServiceUnavailableException('Supabase database access is not configured.');
    this.databaseClient = createClient(url, serviceRoleKey, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } });
    return this.databaseClient;
  }
}
