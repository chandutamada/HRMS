package com.hrms.tracking.controller;

import com.hrms.tracking.dto.EmployeeLiveDto;
import com.hrms.tracking.dto.SessionSyncRequest;
import com.hrms.tracking.dto.SessionSyncResponse;
import com.hrms.tracking.dto.TimelineResponseDto;
import com.hrms.tracking.security.AuthenticatedEmployee;
import com.hrms.tracking.service.SessionSyncService;
import com.hrms.tracking.service.TenantLookupService;
import com.hrms.tracking.service.TimelineService;
import jakarta.validation.Valid;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.web.bind.annotation.*;

import java.util.List;

@RestController
@RequiredArgsConstructor
@Slf4j
public class TrackingRestController {

    private final TimelineService timelineService;
    private final SessionSyncService syncService;
    private final TenantLookupService tenantLookupService;

    /**
     * GET /api/employees/live
     * Fetches the latest known location of active field employees scoped to caller's company
     */
    @GetMapping({"/api/employees/live", "/api/tracking/employees/live"})
    public ResponseEntity<List<EmployeeLiveDto>> getLiveEmployees(
            @AuthenticationPrincipal AuthenticatedEmployee employee) {
        if (employee == null) {
            return ResponseEntity.status(HttpStatus.UNAUTHORIZED).build();
        }
        if (!employee.isHrRole()) {
            return ResponseEntity.status(HttpStatus.FORBIDDEN).build();
        }
        List<EmployeeLiveDto> liveEmployees = timelineService.getLiveEmployees(employee);
        return ResponseEntity.ok(liveEmployees);
    }

    /**
     * GET /api/timeline?userId={id}&date=YYYY-MM-DD
     * Returns full day route points, identified stops, stay durations, total distance, and resolved landmark addresses
     */
    @GetMapping({"/api/timeline", "/api/tracking/timeline"})
    public ResponseEntity<TimelineResponseDto> getTimeline(
            @RequestParam(value = "userId", required = false) String userId,
            @RequestParam(value = "employeeId", required = false) String employeeId,
            @RequestParam(value = "date", required = false) String date,
            @AuthenticationPrincipal AuthenticatedEmployee employee) {

        if (employee == null) {
            return ResponseEntity.status(HttpStatus.UNAUTHORIZED).build();
        }

        boolean isHr = employee.isHrRole();
        String requestedId = (userId != null && !userId.isBlank())
                ? userId
                : (employeeId != null && !employeeId.isBlank() ? employeeId : employee.getUserId());

        TenantLookupService.TargetUserIdentity target =
                tenantLookupService.resolveTargetIdentity(requestedId);
        String targetUserId = target.userId() != null ? target.userId() : requestedId;

        if (!isHr && !employee.getUserId().equals(targetUserId)) {
            return ResponseEntity.status(HttpStatus.FORBIDDEN).build();
        }

        if (isHr && !employee.isTrueSuperAdmin()) {
            String callerCompany = employee.getCompanyId();
            String targetCompany = target.companyId();
            if (callerCompany == null || targetCompany == null || !callerCompany.equals(targetCompany)) {
                return ResponseEntity.status(HttpStatus.FORBIDDEN).build();
            }
        }

        TimelineResponseDto timeline = timelineService.getTimeline(targetUserId, date);
        return ResponseEntity.ok(timeline);
    }

    /**
     * POST /api/sessions/sync
     * Offline sync endpoint for mobile client route batching
     */
    @PostMapping({"/api/sessions/sync", "/api/tracking/sessions/sync"})
    public ResponseEntity<SessionSyncResponse> syncSession(
            @Valid @RequestBody SessionSyncRequest request,
            @AuthenticationPrincipal AuthenticatedEmployee employee) {

        if (employee == null) {
            return ResponseEntity.status(HttpStatus.UNAUTHORIZED).build();
        }

        SessionSyncResponse response = syncService.syncSession(request, employee);
        return ResponseEntity.status(HttpStatus.CREATED).body(response);
    }
}
