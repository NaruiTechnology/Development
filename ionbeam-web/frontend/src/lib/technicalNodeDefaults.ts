/**
 * Representative starting estimate for a native silicon oxide surface layer.
 * A process node does not specify the sample's surface oxide thickness. Literature
 * commonly reports about 1–2 nm for native/chemical SiO₂, so 1.5 nm is the
 * midpoint default for every node; users should replace it with measured stack data.
 * Reference: Plummer et al., Silicon VLSI Technology, chapter 6:
 * https://www.ee.iitb.ac.in/student/~manikandan/share/J%20Plummer%20VLSI/CH6.pdf
 */
export const DEFAULT_TECHNICAL_NODE = "45nm";

export const TECHNICAL_NODE_FIRST_OXIDE_NM = {
  "45nm": 1.5,
  "28nm": 1.5,
  "14nm": 1.5,
  "7nm": 1.5,
  "5nm": 1.5,
  "2nm": 1.5,
  "1nm": 1.5,
} as const;

export type TechnicalNode = keyof typeof TECHNICAL_NODE_FIRST_OXIDE_NM;
export const TECHNICAL_NODES = Object.keys(TECHNICAL_NODE_FIRST_OXIDE_NM) as TechnicalNode[];

export function firstOxideLayerDefaultNM(node: string | undefined): number {
  return node && node in TECHNICAL_NODE_FIRST_OXIDE_NM
    ? TECHNICAL_NODE_FIRST_OXIDE_NM[node as TechnicalNode]
    : TECHNICAL_NODE_FIRST_OXIDE_NM[DEFAULT_TECHNICAL_NODE];
}
