// OM3: which Google primary categories count as healthcare, for one rule that follows from it: automatic replies are
// never available to a healthcare business (Q38). A category id looks like `categories/gcid:dentist`; the slug after
// `gcid:` must EXACTLY equal an entry below (no fragments: "tree_surgeon", "plant_nursery" and "animal_hospital" must not match).
// Note: gcid slugs often differ from the display names (for example "Ear, nose and throat doctor" is `otolaryngologist`).
// Source: Google Business Profile categories via `categories.list`, https://developers.google.com/my-business/reference/businessinformation/rest/v1/categories/list
// (queried through OpenGMB `profile_categories_search`, regions US and AU, language en).
// Verified-on: 2026-11-25.
// Rule: when unsure, lock. A false lock only means replies stay manual; a false unlock could auto-post publicly about a patient.
// Deliberately NOT locked: veterinarians and `animal_hospital` (HIPAA covers human patients), medical_spa, retirement_home,
// massage_therapist, hearing aid stores, medical_billing_service, dental_supply_store.
export const HEALTHCARE_CATEGORY_IDS: ReadonlySet<string> = new Set([
  // doctors and clinics
  "doctor", "general_practitioner", "family_practice_physician", "medical_clinic", "medical_center", "urgent_care_center",
  "community_health_center", "walk_in_clinic", "obstetrics_gynecology_clinic", "ophthalmology_clinic", "urology_clinic",
  "pediatric_clinic", "acupuncture_clinic", "free_clinic", "fertility_clinic", "abortion_clinic", "children_policlinic",
  "chinese_medicine_clinic", "ayurvedic_clinic", "oriental_medicine_clinic",
  // hospitals
  "hospital", "general_hospital", "childrens_hospital", "private_hospital", "university_hospital", "specialized_hospital",
  "psychiatric_hospital", "maternity_hospital", "heart_hospital", "government_hospital", "military_hospital", "veterans_hospital",
  "hospital_department",
  // physicians, assistants and practitioners
  "emergency_care_physician", "occupational_medical_physician", "fertility_physician", "infectious_disease_physician",
  "mens_health_physician", "neonatal_physician", "hyperbaric_medicine_physician", "physician_assistant", "nurse_practitioner",
  "naturopathic_practitioner", "alternative_medicine_practitioner", "holistic_medicine_practitioner", "sports_medicine_physician",
  // medical services
  "medical_office", "medical_group", "medical_diagnostic_imaging_center", "medical_lab", "medical_geneticist", "local_medical_services",
  "occupational_health_service", "home_health_care_service", "child_health_care_centre", "nursing_practice", "nursing_home",
  "nursing_agency", "hospice", "midwife", "pharmacy",
  // dental
  "dentist", "dental_clinic", "orthodontist", "periodontist", "endodontist", "pediatric_dentist", "oral_surgeon", "cosmetic_dentist",
  "prosthodontist", "emergency_dental_service", "dental_implants_periodontist", "dental_hygienist", "dental_implants_provider",
  "oral_maxillofacial_surgeon", "denture_care_center", "dental_radiology",
  // movement, bone, rehab and alternative
  "chiropractor", "physiotherapist", "physiotherapy_center", "physical_rehabilitation_center", "osteopath", "acupuncturist", "podiatrist",
  "orthopedic_clinic", "occupational_therapist", "kinesiotherapist", "iv_therapy_service", "pain_management_physician", "pain_control_clinic",
  // eyes and ears
  "optometrist", "optician", "eye_care_center", "ophthalmologist", "audiologist", "otolaryngologist", "otolaryngology_clinic", "orthoptist",
  // mind
  "psychologist", "psychiatrist", "counselor", "psychotherapist", "mental_health_clinic", "mental_health_service", "child_psychologist",
  "neuropsychologist", "child_psychiatrist", "child_psychotherapist", "emdr_psychotherapist", "family_counselor", "marriage_counselor",
  "health_counselor", "addiction_treatment_center", "applied_behavior_analysis_therapist",
  // surgeons
  "surgeon", "plastic_surgeon", "orthopedic_surgeon", "neurosurgeon", "spine_surgeon", "hand_surgeon", "vascular_surgeon", "bariatric_surgeon",
  "cosmetic_surgeon", "lasik_surgeon", "head_and_neck_surgeon", "cardiovascular_and_thoracic_surgeon", "gastrointestinal_surgeon",
  "transplant_surgeon", "pediatric_surgeon", "pediatric_orthopedic_surgeon",
  // specialists
  "gastroenterologist", "cardiologist", "dermatologist", "pediatric_dermatologist", "oncologist", "surgical_oncologist", "neurologist",
  "pediatrician", "pediatric_cardiologist", "pediatric_neurologist", "pediatric_oncologist", "gynecologist", "gynecologist_only", "urologist",
  "endocrinologist", "allergist", "rheumatologist", "radiologist", "nephrologist", "pulmonologist", "speech_pathologist", "dialysis_center", "sleep_clinic", "cancer_treatment_center", "dietitian",
]);

export function isHealthcareCategory(categoryId: string | null | undefined): boolean {
  if (!categoryId) return false;
  const slug = categoryId.toLowerCase().replace(/^categories\//, "").replace(/^gcid:/, "");
  return HEALTHCARE_CATEGORY_IDS.has(slug);
}
