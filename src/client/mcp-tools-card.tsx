import type { Translation } from "./i18n.js";
import { MenuSelect } from "./menu-select.js";

/** The manager's four MCP tool levels, from open to closed. */
export type McpToolsLevel = "all" | "no-remember" | "read-only" | "off";

/** Parse a persisted level; anything else means the card stays hidden. */
export function mcpToolsLevelOf(value: unknown): McpToolsLevel | undefined {
  return value === "all" || value === "no-remember" || value === "read-only" || value === "off" ? value : undefined;
}

/** Which OpenViking MCP tools the model may call. Automatic memory is HTTP, so
 * every level keeps capture, commit and recall working; the card says so. */
export function McpToolsCard(props: {
  value: McpToolsLevel;
  busy: boolean;
  status: string;
  onChange: (level: McpToolsLevel) => void;
  t: Translation;
}) {
  const { value, busy, status, onChange, t } = props;
  return <section className="ovm-card" aria-label={t("mcpToolsTitle")}>
    <h2>{t("mcpToolsTitle")}</h2>
    <div className="ovm-tuningField">
      <label htmlFor="ovm-mcp-tools">{t("mcpToolsLabel")}</label>
      <MenuSelect
        id="ovm-mcp-tools"
        label={t("mcpToolsLabel")}
        describedBy="ovm-mcp-tools-hint"
        value={value}
        disabled={busy}
        options={[
          { value: "all", label: t("mcpToolsAll") },
          { value: "no-remember", label: t("mcpToolsNoRemember") },
          { value: "read-only", label: t("mcpToolsReadOnly") },
          { value: "off", label: t("mcpToolsOff") },
        ]}
        onChange={(next) => {
          const level = mcpToolsLevelOf(next);
          if (level) onChange(level);
        }}
      />
      <p className="ovm-hint" id="ovm-mcp-tools-hint">{t("mcpToolsHint")}</p>
    </div>
    {status !== "" ? <p className="ovm-status" role="status">{status}</p> : null}
  </section>;
}
