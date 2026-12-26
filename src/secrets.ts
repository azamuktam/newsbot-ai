import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";

const cache = new Map<string, string>();
const ssm = new SSMClient({});

export async function getSecret(ssmName: string, fallbackEnv?: string): Promise<string> {
  const cached = cache.get(ssmName);
  if (cached) return cached;

  const isLambda = Boolean(process.env.AWS_LAMBDA_FUNCTION_NAME);
  const fromEnv = !isLambda && fallbackEnv ? process.env[fallbackEnv] : undefined;
  if (fromEnv) {
    cache.set(ssmName, fromEnv);
    return fromEnv;
  }

  const out = await ssm.send(new GetParameterCommand({ Name: ssmName, WithDecryption: true }));
  const value = out.Parameter?.Value;
  if (!value) throw new Error(`SSM parameter not found: ${ssmName}`);

  cache.set(ssmName, value);
  return value;
}

export function getDeepSeekKey(): Promise<string> {
  return getSecret("/newsbot/deepseek-key", "DEEPSEEK_API_KEY");
}

export function getOpenAIKey(): Promise<string> {
  return getSecret("/newsbot/open-ai-key", "OPENAI_API_KEY");
}
