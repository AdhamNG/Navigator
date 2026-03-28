/**
 * Dependencies (e.g. three.js FileLoader with responseType "json") call Response.json().
 * Empty bodies throw an opaque "Unexpected end of JSON input" from the engine.
 * This patch parses via text first and rejects with a clearer SyntaxError.
 *
 * Import this module once before three/monaco (see main.js and ar-preview.js).
 */
if (typeof Response !== 'undefined' && !Response.prototype._navmeJsonPatched) {
  Response.prototype.json = function patchedJson() {
    return this.text().then((raw) => {
      const t = (raw ?? '').trim();
      if (!t) {
        return Promise.reject(
          new SyntaxError(
            'Empty response body (not valid JSON). For MultiSet calls, ensure /api/multiset is proxied (Vite dev or Node preview), not a plain static host.',
          ),
        );
      }
      try {
        return JSON.parse(t);
      } catch (e) {
        const preview = t.length > 160 ? `${t.slice(0, 160)}…` : t;
        const err = new SyntaxError(`Invalid JSON in response: ${preview}`);
        err.cause = e;
        return Promise.reject(err);
      }
    });
  };
  Response.prototype._navmeJsonPatched = true;
}
