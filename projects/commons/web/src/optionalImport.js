const optional = new WeakSet();

// For a file the page does very well without, such as a visit counter. Its absence never reloads the page.
export const optionalImport = importer => importer().catch(error => {
  if (error instanceof Object) optional.add(error);
  throw error;
});

export const wasOptional = error => optional.has(error);
