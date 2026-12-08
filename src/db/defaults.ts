/** Default categories seeded for every new user. Colors follow DESIGN.md tokens. */
export const DEFAULT_CATEGORIES = [
  // Expense
  { name: 'Housing', type: 'expense', icon: 'home', color: '#F96D57' },
  { name: 'Food & Dining', type: 'expense', icon: 'utensils', color: '#F5A623' },
  { name: 'Transport', type: 'expense', icon: 'car', color: '#56CCF2' },
  { name: 'Utilities', type: 'expense', icon: 'bolt', color: '#E5C17B' },
  { name: 'Healthcare', type: 'expense', icon: 'heart-pulse', color: '#FF8A80' },
  { name: 'Shopping', type: 'expense', icon: 'shopping-bag', color: '#C792EA' },
  { name: 'Entertainment', type: 'expense', icon: 'film', color: '#7FB3D5' },
  { name: 'Education', type: 'expense', icon: 'graduation-cap', color: '#9AA4B2' },
  // Income
  { name: 'Salary', type: 'income', icon: 'briefcase', color: '#2DD4A0' },
  { name: 'Freelance', type: 'income', icon: 'laptop', color: '#56CCF2' },
  { name: 'Investments', type: 'income', icon: 'trending-up', color: '#E5C17B' },
  { name: 'Other Income', type: 'income', icon: 'sparkles', color: '#9AA4B2' },
] as const satisfies ReadonlyArray<{ name: string; type: 'expense' | 'income'; icon: string; color: string }>;
