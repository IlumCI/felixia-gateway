export interface IntegrationContext {
  /** Felixia base URL without /v1, e.g. http://127.0.0.1:7070 */
  baseUrl: string;
  apiKey?: string;
  models: string[];
  projectDir: string;
}

export interface Integration {
  id: string;
  label: string;
  hint: string;
  /** Writes the client config and returns a summary line. */
  configure(context: IntegrationContext): Promise<string | undefined>;
}
