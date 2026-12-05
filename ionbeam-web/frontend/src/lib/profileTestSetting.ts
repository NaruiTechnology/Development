/** Whether the Profile test is enabled for the current stream configuration. */
export function profileTestEnabled(config: unknown, statusIsProduction?: boolean): boolean {
  const values = config && typeof config === "object" ? config as Record<string, unknown> : {};
  const isProduction = typeof values.IsProduction === "boolean"
    ? values.IsProduction
    : statusIsProduction === true;
  return !isProduction && values.EnableProfileTest !== false;
}
