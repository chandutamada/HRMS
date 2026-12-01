class CompanyUtils {
  /// Returns true ONLY for Centurion University Admission Staff (CUTMAP / legacy GTIB).
  /// SUPERBEE and GTIDS return false and retain all standard HRMS features.
  static bool isCenturionAdmissionStaff(Map<String, dynamic>? userData) {
    if (userData == null) return false;
    final company = userData['company'] as Map<String, dynamic>?;
    final code = (company?['code'] ?? userData['companyCode'] ?? '')
        .toString()
        .toUpperCase()
        .trim();
    final name = (company?['name'] ?? userData['companyName'] ?? '')
        .toString()
        .toUpperCase()
        .trim();

    return code == 'CUTMAP' ||
        code == 'GTIB' ||
        name.contains('CENTURION');
  }

  static String getCompanyName(
    Map<String, dynamic>? userData, {
    String fallback = 'HRMS Organization',
  }) {
    final company = userData?['company'] as Map<String, dynamic>?;
    final name = company?['name']?.toString().trim();
    if (name != null && name.isNotEmpty) return name;
    return fallback;
  }
}
