/**
 * Green & Umin Web - Cloudflare Worker API + 靜態資產路由
 *
 * 端點：
 * - GET  /api/meta           取得所有檔案 metadata（id, author, updated_at, content_hash），不回傳全文
 * - GET  /api/draft?id=...   取得單一檔案全文與 metadata
 * - POST /api/draft          新增或更新單一檔案（伺服器端計算 SHA-256 content_hash）
 * - 其他路徑                  交由 Cloudflare Workers Static Assets 處理
 */

const MAX_CONTENT_BYTES = 1_900_000; // 低於 D1 單列 2,000,000 bytes 硬上限，保留欄位安全餘裕

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Content-Type, X-Room-Secret",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS"
    }
  });
}

function isValidDraftId(id) {
  return (
    typeof id === "string" &&
    id.length > 0 &&
    id.length <= 128 &&
    id.endsWith(".md") &&
    !id.includes("/") &&
    !id.includes("\\") &&
    !id.includes("..")
  );
}

async function computeSha256(text) {
  const normalized = String(text || "").replace(/\r\n/g, "\n").trim();
  const data = new TextEncoder().encode(normalized);
  const hashBuffer = await crypto.subtle.digest("SHA-256", data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map((b) => b.toString(16).padStart(2, "0")).join("");
}

function checkRoomSecret(request, env) {
  const expected = (env.ROOM_SECRET || "").trim();
  if (!expected) return true;
  const provided = (request.headers.get("X-Room-Secret") || "").trim();
  return provided === expected;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const { pathname } = url;

    if (pathname.startsWith("/api/")) {
      if (request.method === "OPTIONS") {
        return jsonResponse({ ok: true }, 204);
      }

      if (!env.DB) {
        return jsonResponse({ error: "D1 database binding (DB) is not configured" }, 500);
      }

      if (!checkRoomSecret(request, env)) {
        return jsonResponse({ error: "Unauthorized" }, 401);
      }

      if (pathname === "/api/meta" && request.method === "GET") {
        const { results } = await env.DB.prepare(
          "SELECT id, author, updated_at, content_hash FROM green_umin_drafts"
        ).all();
        return jsonResponse({ files: results || [] });
      }

      if (pathname === "/api/draft" && request.method === "GET") {
        const id = url.searchParams.get("id") || "";
        if (!isValidDraftId(id)) {
          return jsonResponse({ error: "Invalid draft id" }, 400);
        }
        const row = await env.DB.prepare(
          "SELECT id, content, content_hash, author, updated_at FROM green_umin_drafts WHERE id = ?1"
        )
          .bind(id)
          .first();
        if (!row) {
          return jsonResponse({ error: "Not found" }, 404);
        }
        return jsonResponse(row);
      }

      if (pathname === "/api/draft" && request.method === "POST") {
        let body;
        try {
          body = await request.json();
        } catch {
          return jsonResponse({ error: "Invalid JSON body" }, 400);
        }

        const id = body && body.id;
        const content = body && body.content;
        const author = body && typeof body.author === "string" ? body.author.trim() : "";
        const updatedAt =
          body && typeof body.updated_at === "string" && body.updated_at.trim()
            ? body.updated_at.trim()
            : new Date().toISOString();
        const hasBaseHash = body && typeof body.base_hash === "string";
        const baseHash = hasBaseHash ? body.base_hash.trim() : "";
        const force = Boolean(body && body.force);

        if (!isValidDraftId(id) || typeof content !== "string") {
          return jsonResponse({ error: "Invalid id or content" }, 400);
        }

        const byteLen = new TextEncoder().encode(content).length;
        if (byteLen > MAX_CONTENT_BYTES) {
          return jsonResponse(
            {
              error: `檔案超過單列安全上限（${byteLen.toLocaleString()} bytes > ${MAX_CONTENT_BYTES.toLocaleString()} bytes），請拆分為新章節！`
            },
            413
          );
        }

        if (hasBaseHash && !force) {
          const existing = await env.DB.prepare(
            "SELECT content_hash, author, updated_at FROM green_umin_drafts WHERE id = ?1"
          )
            .bind(id)
            .first();
          if (existing && existing.content_hash && existing.content_hash !== baseHash) {
            return jsonResponse(
              {
                error: "Conflict: cloud version has changed",
                conflict: true,
                cloud_hash: existing.content_hash,
                cloud_author: existing.author || "",
                cloud_updated_at: existing.updated_at || ""
              },
              409
            );
          }
        }

        const contentHash = await computeSha256(content);

        await env.DB.prepare(
          `INSERT INTO green_umin_drafts (id, content, content_hash, author, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5)
           ON CONFLICT(id) DO UPDATE SET
             content = excluded.content,
             content_hash = excluded.content_hash,
             author = excluded.author,
             updated_at = excluded.updated_at`
        )
          .bind(id, content, contentHash, author, updatedAt)
          .run();

        return jsonResponse({
          ok: true,
          id,
          content_hash: contentHash,
          author,
          updated_at: updatedAt
        });
      }

      return jsonResponse({ error: "Not found" }, 404);
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return new Response("Not Found", { status: 404 });
  }
};
