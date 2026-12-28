import React, { useMemo, useState } from "react";
import { Tabs } from "radix-ui";
import { listProviderSpecs } from "../lib/providers/registry.js";

const ALL_PROVIDERS = listProviderSpecs();

/**
 * Short console names for accessible link labels. The visible link text stays
 * "Console" in every row, while each link gets a distinct name such as
 * "Groq console" or "Google AI Studio console".
 */
const CONSOLE_NAMES = {
  groq: "Groq",
  mistral: "Mistral",
  gemini: "Google AI Studio",
  deepgram: "Deepgram",
  assemblyai: "AssemblyAI",
  gladia: "Gladia",
  cloudflare: "Cloudflare Workers AI",
  elevenlabs: "ElevenLabs",
  huggingface: "Hugging Face",
  openrouter: "OpenRouter",
  openai: "OpenAI Whisper",
  custom: "Local or custom Whisper",
};

/**
 * Supported providers section. Loaded lazily by `App.jsx` when the section
 * approaches the viewport, so Radix Tabs and the provider registry stay out of
 * the first paint bundle.
 */
export function ProviderSection() {
  const [providerFilter, setProviderFilter] = useState("all");

  const visibleProviders = useMemo(() => {
    if (providerFilter === "free") {
      return ALL_PROVIDERS.filter(
        (p) =>
          p.badge.toLowerCase().includes("free") ||
          p.badge.toLowerCase().includes("credit") ||
          p.id === "custom"
      );
    }
    if (providerFilter === "translate") {
      return ALL_PROVIDERS.filter((p) => p.supportsTranslation);
    }
    return ALL_PROVIDERS;
  }, [providerFilter]);

  const table = (
    <div className="data-table-wrap">
      <table className="data-table">
        <thead>
          <tr>
            <th>Provider</th>
            <th>Default model</th>
            <th>Pricing and free tier notes</th>
            <th style={{ textAlign: "right" }}>Key console</th>
          </tr>
        </thead>
        <tbody>
          {visibleProviders.map((spec) => (
            <tr key={spec.id}>
              <td style={{ fontWeight: 600 }}>{spec.name}</td>
              <td>
                <code>{spec.defaultModel}</code>
              </td>
              <td style={{ color: "var(--ink-secondary)" }}>
                {spec.freeTierSummary}
              </td>
              <td style={{ textAlign: "right" }}>
                <a
                  className="link"
                  href={spec.keyUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label={`${CONSOLE_NAMES[spec.id] || spec.name} console`}
                >
                  Console
                </a>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );

  return (
    <section className="section-block">
      <Tabs.Root value={providerFilter} onValueChange={setProviderFilter}>
        <div
          style={{
            display: "flex",
            alignItems: "flex-end",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: "16px",
            marginBottom: "22px",
          }}
        >
          <div>
            <h2 className="section-heading" style={{ marginBottom: "6px" }}>
              Twelve speech-to-text providers with automatic failover
            </h2>
            <p className="section-prose" style={{ marginBottom: 0 }}>
              Order your preferred providers in a queue. If your primary key hits an HTTP 429 rate limit, LM Subs retries the next configured provider automatically.
            </p>
          </div>

          <Tabs.List
            className="radix-tabs-list"
            aria-label="Filter speech-to-text providers"
          >
            <Tabs.Trigger className="radix-tabs-trigger" value="all">
              All ({ALL_PROVIDERS.length})
            </Tabs.Trigger>
            <Tabs.Trigger className="radix-tabs-trigger" value="free">
              Free tier friendly
            </Tabs.Trigger>
            <Tabs.Trigger className="radix-tabs-trigger" value="translate">
              Translation
            </Tabs.Trigger>
          </Tabs.List>
        </div>

        <Tabs.Content value="all" forceMount hidden={providerFilter !== "all"}>
          {providerFilter === "all" ? table : null}
        </Tabs.Content>
        <Tabs.Content value="free" forceMount hidden={providerFilter !== "free"}>
          {providerFilter === "free" ? table : null}
        </Tabs.Content>
        <Tabs.Content value="translate" forceMount hidden={providerFilter !== "translate"}>
          {providerFilter === "translate" ? table : null}
        </Tabs.Content>
      </Tabs.Root>
    </section>
  );
}
