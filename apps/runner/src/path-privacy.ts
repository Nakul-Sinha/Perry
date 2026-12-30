// Credential-designated components are separate from general context
// exclusions. Hidden, generated and fixture paths are not private by default.
const credentialPart = /(?:^|[._-])(?:credentials?|secrets?|passwords?|passwd|(?:api|access|auth|private)[_-]?(?:keys?|tokens?))(?=$|[._-])/i;
export function credentialPath(path:string): boolean {
  return path.split("/").some(part => credentialPart.test(part) || /^\.env(?:rc$|\.|$)/i.test(part));
}

const sensitiveName = /password|passwd|secret|token|credential|authorization|(?:api|access|auth|private)[_-]?(?:keys?|tokens?)/i;
export function privateIdentifierName(value:string): boolean {return sensitiveName.test(value);}

export function privateIdentifierAssignment(text:string): boolean {
  // An opening quote is sufficient: malformed or multiline literals are not
  // safe to expose either, and parsing their contents is unnecessary here.
  return [...text.matchAll(/\b([A-Za-z_$][A-Za-z0-9_$]*)["']?(?:[ \t]*:[ \t]*[A-Za-z_$][A-Za-z0-9_$.[\]<>|? ,]{0,120})?\s*[:=]\s*["'`]/g)]
    .some(match => privateIdentifierName(match[1]!));
}

// Permit standalone credential words in prose while withholding compound
// names, including lowercase names. This is a heuristic, not proof.
export function privateIdentifierText(text:string): boolean {
  return (text.match(/[A-Za-z_$][A-Za-z0-9_$]*/g) ?? []).some(word =>
    !/^(?:passwords?|passwd|secrets?|tokens?|credentials?|authorization)$/i.test(word) && privateIdentifierName(word));
}
