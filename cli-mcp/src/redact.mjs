export function credentialRedactor(profile) {
  const values = [profile?.clientSecret, ...Object.entries(profile?.credentials || {}).filter(([key]) => /token$/.test(key)).map(([, value]) => value)]
    .filter(value => typeof value === 'string' && value.length >= 8);
  const variants = [...new Set(values.flatMap(value => [value, encodeURIComponent(value)]))];
  return text => {
    let result = String(text ?? '');
    for (const value of variants) result = result.split(value).join('[redacted]');
    return result.replace(/(\bBearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[redacted]')
      .replace(/((?:access_token|refresh_token|id_token|client_secret)["']?\s*[:=]\s*["']?)[^"'\s&,}]+/gi, '$1[redacted]');
  };
}
