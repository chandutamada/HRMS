package com.hrms.tracking.controller;

import com.hrms.tracking.dto.EmployeeLiveDto;
import com.hrms.tracking.dto.SessionSyncRequest;
import com.hrms.tracking.dto.SessionSyncResponse;
import com.hrms.tracking.dto.TimelineResponseDto;
import com.hrms.tracking.security.AuthenticatedEmployee;
import com.hrms.tracking.service.SessionSyncService;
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

    /**
     * GET /api/employees/live
     * Fetches the latest known location of all active field employees
     */
    @GetMapping({"/api/employees/live", "/api/tracking/employees/live"})
    public ResponseEntity<List<EmployeeLiveDto>> getLiveEmployees(
            @AuthenticationPrincipal AuthenticatedEmployee employee) {
        if (employee == null) {
            return ResponseEntity.status(HttpStatus.UNAUTHORIZED).build();
        }
        boolean isHr = employee.getRoles().stream()
                .anyMatch(r -> r.equals("SUPER_ADMIN") || r.equals("HR_ADMIN") || r.equals("HR_MANAGER"));
        if (!isHr) {
            return ResponseEntity.status(HttpStatus.FORBIDDEN).build();
        }
        List<EmployeeLiveDto> liveEmployees = timelineService.getLiveEmployees();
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

        boolean isHr = employee.getRoles().stream()
                .anyMatch(r -> r.equals("SUPER_ADMIN") || r.equals("HR_ADMIN") || r.equals("HR_MANAGER"));

        String targetUserId = (userId != null || employeeId != null)
                ? (userId != null ? userId : employeeId)
                : employee.getUserId();

        if (!isHr && !employee.getUserId().equals(targetUserId)) {
            return ResponseEntity.status(HttpStatus.FORBIDDEN).build();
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
