export function writeLog(event, fields = {}, level = 'info') {
  console[level](JSON.stringify({ timestamp: new Date().toISOString(), level, event, ...fields }));
}

export function errorDetails(error) {
  // HTTP and Discord errors can carry request bodies, URLs, or credentials.
  const code = error?.code ?? error?.cause?.code;
  return {
    errorName: typeof error?.name === 'string' && /^[A-Za-z]+(?:Error|Exception)$/.test(error.name)
      ? error.name : 'Error',
    code: Number.isInteger(code) || (typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,48}$/.test(code))
      ? code : undefined,
    status: Number.isInteger(error?.status) ? error.status : undefined,
    provider: ['NVIDIA', 'Tavily'].includes(error?.provider) ? error.provider : undefined,
    modelDegraded: error?.modelDegraded || undefined,
  };
}
