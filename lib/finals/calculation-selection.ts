export type CalculationTemplateCapability = {
  objectiveIds: string[];
  documentIds: string[];
};

export function canCalculateForSelection(
  selectedObjectiveIds: Iterable<string>,
  capabilities?: {
    calculationObjectives?: string[];
    calculationTemplates?: CalculationTemplateCapability[];
  },
  documentIds?: string[],
): boolean {
  const allowedObjectives = new Set(selectedObjectiveIds);
  if (!allowedObjectives.size || !capabilities) return false;
  if (capabilities.calculationTemplates) {
    const allowedDocuments = documentIds?.length ? new Set(documentIds) : null;
    return capabilities.calculationTemplates.some(
      (template) =>
        template.objectiveIds.some((id) => allowedObjectives.has(id)) &&
        (!allowedDocuments || template.documentIds.every((id) => allowedDocuments.has(id))),
    );
  }
  const objectives = capabilities.calculationObjectives ?? [];
  return objectives.some((id) => allowedObjectives.has(id));
}
