import https from "https";
import { publicClient } from "../provider";
import abi from "./abi";

// Legacy Chainalysis Sanctions Oracle on Ethereum mainnet.
// Note: Chainalysis stopped updating this public contract in March 2026, so
// SanctionedAddressesAdded logs stop at that cutoff. For post-March 2026
// screening, point at another maintained oracle or use an HTTPS sanctions API
// (see `checkAddressSanctions` below).
const CHAINALYSIS_OFAC_ORACLE_ADDRESS =
  "0x40C57923924B5c5c5455c48D93317139ADDaC8fb";

const API_TIMEOUT_MS = 8_000;
const MAX_API_BYTES = 64 * 1024;

export const getFilter = async () => {
  const filter = await publicClient.createContractEventFilter({
    abi,
    address: CHAINALYSIS_OFAC_ORACLE_ADDRESS,
    eventName: "SanctionedAddressesAdded",
    //@ts-expect-error
    fromBlock: 14356508n,
    toBlock: "latest",
  });
  return filter;
};

export const getFilteredLogs = async () => {
  const filter = await getFilter();
  const logs = await publicClient.getFilterLogs({ filter });
  return logs;
};

/**
 * Optional HTTPS check against a sanctions API implementing
 * `GET {origin}/v1/check/{address}?only=sanctions` (e.g.
 * `https://eaglevirtual.com`, keyless across 10 government sanctions lists).
 * Fails closed on HTTP, timeout, size, or incomplete-coverage errors.
 */
export const checkAddressSanctions = (
  address: string,
  baseUrl = process.env.SANCTIONS_API_URL || "https://eaglevirtual.com"
): Promise<boolean> => {
  let base: URL;
  try {
    base = new URL(baseUrl.trim());
  } catch {
    return Promise.reject(new Error("SANCTIONS_API_URL must be a valid https:// URL"));
  }
  if (base.protocol !== "https:" || base.username || base.password) {
    return Promise.reject(
      new Error("SANCTIONS_API_URL must use an https:// origin without credentials")
    );
  }
  const basePath = base.pathname.replace(/\/+$/, "");
  const endpoint = new URL(base.origin);
  endpoint.pathname = `${basePath}/v1/check/${encodeURIComponent(address.trim())}`;
  endpoint.searchParams.set("only", "sanctions");

  return new Promise((resolve, reject) => {
    const req = https.get(
      endpoint,
      { headers: { Accept: "application/json" }, timeout: API_TIMEOUT_MS },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status < 200 || status >= 300) {
          res.resume();
          reject(new Error(`Sanctions API returned HTTP ${status}`));
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > MAX_API_BYTES) {
            req.destroy(new Error("Sanctions API response exceeded 64 KiB"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          try {
            const payload = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as {
              sanctions?: { complete?: unknown; status?: unknown };
            };
            if (payload.sanctions?.complete !== true) {
              reject(new Error("Sanctions API coverage was incomplete"));
              return;
            }
            if (payload.sanctions.status === "SANCTIONED") {
              resolve(true);
              return;
            }
            if (
              payload.sanctions.status === "NONE" ||
              payload.sanctions.status === "UNSANCTIONED"
            ) {
              resolve(false);
              return;
            }
            reject(
              new Error(`Unexpected sanctions API status: ${String(payload.sanctions.status)}`)
            );
          } catch (err) {
            reject(err);
          }
        });
      }
    );
    req.on("timeout", () =>
      req.destroy(new Error(`Sanctions API timed out after ${API_TIMEOUT_MS}ms`))
    );
    req.on("error", reject);
  });
};
