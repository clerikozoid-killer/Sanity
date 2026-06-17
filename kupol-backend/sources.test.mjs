import assert from "node:assert/strict";
import { applySourceAssessments, mergeSources, rateSources } from "./sources.js";

const grounding = [
  { title: "reuters.com", url: "https://vertexaisearch.cloud.google.com/grounding-api-redirect/abc" },
];

const parsedSources = [
  {
    title: "Reuters direct citation",
    url: "https://www.reuters.com/world/example",
    stance: "contradicts",
    assessment_note: "Reuters reports a conflicting version.",
  },
];

{
  const merged = mergeSources(grounding, parsedSources);
  const { sources, quality } = rateSources(merged);
  assert.equal(sources.length, 1);
  assert.equal(sources[0].domain, "reuters.com");
  assert.equal(sources[0].stance, "contradicts");
  assert.equal(sources[0].assessment_note, "Reuters reports a conflicting version.");
  assert.equal(quality.byStance.contradicts, 1);
}

{
  const assessed = applySourceAssessments(grounding, [
    {
      source: "News agency citation",
      url: "https://www.reuters.com/world/example",
      stance: "supports",
      note: "The URL points to the same domain as the grounding chunk.",
    },
  ]);
  const { sources } = rateSources(assessed);
  assert.equal(sources[0].stance, "supports");
  assert.equal(sources[0].assessment_note, "The URL points to the same domain as the grounding chunk.");
}

{
  const merged = mergeSources(grounding, [
    { title: "Associated Press", url: "https://apnews.com/article/example", stance: "supports" },
  ]);
  const { sources, quality } = rateSources(merged);
  assert.equal(sources.length, 2);
  assert.equal(quality.byStance.supports, 1);
}

console.log("sources tests passed");
