package com.hrms.tracking.service;

import com.hrms.tracking.entity.TrackingSession;
import com.hrms.tracking.repository.TrackingSessionRepository;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;

import java.util.List;
import java.util.Map;

@Service
@RequiredArgsConstructor
@Slf4j
public class TenantLookupService {

    private final JdbcTemplate jdbcTemplate;
    private final TrackingSessionRepository sessionRepository;

    public record TargetUserIdentity(String userId, String companyId) {}

    /**
     * Resolve a target userId or employeeId to its canonical userId and companyId.
     * Checks shared users/employees tables first, then tracking_sessions fallback.
     */
    public TargetUserIdentity resolveTargetIdentity(String userOrEmployeeId) {
        if (userOrEmployeeId == null || userOrEmployeeId.isBlank()) {
            return new TargetUserIdentity(null, null);
        }

        try {
            List<Map<String, Object>> userRows = jdbcTemplate.queryForList(
                    "SELECT id, companyId FROM users WHERE id = ? LIMIT 1",
                    userOrEmployeeId
            );
            if (!userRows.isEmpty()) {
                Object cid = userRows.get(0).get("companyId");
                return new TargetUserIdentity(userOrEmployeeId, cid != null ? cid.toString() : null);
            }

            List<Map<String, Object>> empRows = jdbcTemplate.queryForList(
                    "SELECT userId, companyId FROM employees WHERE id = ? OR userId = ? LIMIT 1",
                    userOrEmployeeId, userOrEmployeeId
            );
            if (!empRows.isEmpty()) {
                Object uid = empRows.get(0).get("userId");
                Object cid = empRows.get(0).get("companyId");
                return new TargetUserIdentity(
                        uid != null ? uid.toString() : userOrEmployeeId,
                        cid != null ? cid.toString() : null
                );
            }
        } catch (Exception e) {
            log.debug("JDBC tenant lookup fallback triggered for {}: {}", userOrEmployeeId, e.getMessage());
        }

        List<TrackingSession> byUser = sessionRepository.findByUserIdOrderByStartTimeDesc(userOrEmployeeId);
        if (!byUser.isEmpty()) {
            TrackingSession s = byUser.get(0);
            return new TargetUserIdentity(s.getUserId(), s.getCompanyId());
        }

        List<TrackingSession> byEmp = sessionRepository.findByEmployeeIdOrderByStartTimeDesc(userOrEmployeeId);
        if (!byEmp.isEmpty()) {
            TrackingSession s = byEmp.get(0);
            return new TargetUserIdentity(s.getUserId(), s.getCompanyId());
        }

        return new TargetUserIdentity(userOrEmployeeId, null);
    }

    public String resolveCompanyId(String userOrEmployeeId) {
        return resolveTargetIdentity(userOrEmployeeId).companyId();
    }
}
