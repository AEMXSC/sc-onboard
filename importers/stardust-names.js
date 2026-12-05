// Stardust's names for a component's parts (isomorphic: the DOM importer uses it in the hosted runner too).
/** The author field a part fills, if Stardust names one. */
export function propertyFor(components, component, part) {
  return components.get(component)?.properties.find((p) => p.part === part) ?? null;
}
