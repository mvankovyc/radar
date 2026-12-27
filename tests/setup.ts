// Fail any test that reaches the real network through global fetch.
// Code under test must receive an injected transport instead.
globalThis.fetch = (input: string | URL | Request): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  return Promise.reject(new Error(`Unexpected real network call in test: ${url}`));
};
