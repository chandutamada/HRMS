package com.hrms.tracking;

import com.hrms.tracking.controller.TrackingRestController;
import com.hrms.tracking.controller.TrackingWebSocketController;
import com.hrms.tracking.dto.EmployeeLiveDto;
import com.hrms.tracking.dto.LiveTelemetryPacket;
import com.hrms.tracking.dto.SessionDetailDto;
import com.hrms.tracking.dto.TimelineResponseDto;
import com.hrms.tracking.entity.TrackingSession;
import com.hrms.tracking.repository.CheckpointRepository;
import com.hrms.tracking.repository.RoutePointRepository;
import com.hrms.tracking.repository.TimelineStopRepository;
import com.hrms.tracking.repository.TrackingSessionRepository;
import com.hrms.tracking.security.AuthenticatedEmployee;
import com.hrms.tracking.service.*;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.messaging.simp.SimpMessagingTemplate;
import org.springframework.security.access.AccessDeniedException;
import org.springframework.security.authentication.UsernamePasswordAuthenticationToken;

import java.time.LocalDateTime;
import java.util.List;
import java.util.Optional;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.*;

class TrackingSecurityTest {

    private AuthenticatedEmployee superbeeHr;
    private AuthenticatedEmployee superAdmin;
    private AuthenticatedEmployee gtidsEmp;

    @BeforeEach
    void setUp() {
        superbeeHr = AuthenticatedEmployee.builder()
                .userId("hr-superbee")
                .email("hr@superbee.test")
                .companyId("comp-superbee")
                .isSuperAdmin(false)
                .roles(List.of("HR_MANAGER"))
                .build();

        superAdmin = AuthenticatedEmployee.builder()
                .userId("sa-1")
                .email("sa@platform.test")
                .companyId(null)
                .isSuperAdmin(true)
                .roles(List.of("SUPER_ADMIN"))
                .build();

        gtidsEmp = AuthenticatedEmployee.builder()
                .userId("u-gtids-1")
                .email("priya@gtids.test")
                .companyId("comp-gtids")
                .isSuperAdmin(false)
                .roles(List.of("EMPLOYEE"))
                .build();
    }

    @Test
    void getTimeline_blocksCrossCompanyHrAndAllowsSameCompanyOrSuperAdmin() {
        TimelineService timelineService = mock(TimelineService.class);
        SessionSyncService syncService = mock(SessionSyncService.class);
        TenantLookupService tenantLookup = mock(TenantLookupService.class);

        when(tenantLookup.resolveTargetIdentity("u-gtids-1"))
                .thenReturn(new TenantLookupService.TargetUserIdentity("u-gtids-1", "comp-gtids"));
        when(timelineService.getTimeline(eq("u-gtids-1"), any()))
                .thenReturn(TimelineResponseDto.builder().userId("u-gtids-1").build());

        TrackingRestController controller =
                new TrackingRestController(timelineService, syncService, tenantLookup);

        // SUPERBEE HR_MANAGER cannot read GTIDS employee timeline
        ResponseEntity<TimelineResponseDto> crossRes =
                controller.getTimeline("u-gtids-1", null, "2026-12-14", superbeeHr);
        assertEquals(HttpStatus.FORBIDDEN, crossRes.getStatusCode());
        verify(timelineService, never()).getTimeline(eq("u-gtids-1"), any());

        // True SUPER_ADMIN can read timeline
        ResponseEntity<TimelineResponseDto> saRes =
                controller.getTimeline("u-gtids-1", null, "2026-12-14", superAdmin);
        assertEquals(HttpStatus.OK, saRes.getStatusCode());
    }

    @Test
    void getLiveEmployees_filtersOutOtherCompanyTelemetry() {
        TrackingSessionRepository sessionRepo = mock(TrackingSessionRepository.class);
        RoutePointRepository routeRepo = mock(RoutePointRepository.class);
        TimelineStopRepository stopRepo = mock(TimelineStopRepository.class);
        ReverseGeocodingService geo = mock(ReverseGeocodingService.class);
        MapMatchingService mapMatch = mock(MapMatchingService.class);
        TenantLookupService tenantLookup = mock(TenantLookupService.class);

        AsyncTrackingBatchService batchService =
                new AsyncTrackingBatchService(sessionRepo, routeRepo, tenantLookup);

        batchService.enqueue(LiveTelemetryPacket.builder()
                .userId("u-superbee-1")
                .companyId("comp-superbee")
                .latitude(17.7)
                .longitude(83.3)
                .accuracy(5.0)
                .timestamp("2026-12-14T10:00:00Z")
                .build());
        batchService.enqueue(LiveTelemetryPacket.builder()
                .userId("u-gtids-1")
                .companyId("comp-gtids")
                .latitude(20.3)
                .longitude(85.8)
                .accuracy(5.0)
                .timestamp("2026-12-14T10:00:00Z")
                .build());

        TimelineService timelineService = new TimelineService(
                sessionRepo, routeRepo, stopRepo, geo, batchService, mapMatch, tenantLookup);

        List<EmployeeLiveDto> superbeeView = timelineService.getLiveEmployees(superbeeHr);
        assertEquals(1, superbeeView.size());
        assertEquals("u-superbee-1", superbeeView.get(0).getUserId());

        List<EmployeeLiveDto> saView = timelineService.getLiveEmployees(superAdmin);
        assertEquals(2, saView.size());
    }

    @Test
    void getSessionById_blocksCrossCompanyHr() {
        TrackingSessionRepository sessionRepo = mock(TrackingSessionRepository.class);
        RoutePointRepository routeRepo = mock(RoutePointRepository.class);
        CheckpointRepository checkpointRepo = mock(CheckpointRepository.class);

        SessionSyncService service = new SessionSyncService(sessionRepo, routeRepo, checkpointRepo);

        TrackingSession gtidsSession = TrackingSession.builder()
                .id("sess-gtids-1")
                .userId("u-gtids-1")
                .companyId("comp-gtids")
                .startTime(LocalDateTime.now())
                .build();

        when(sessionRepo.findById("sess-gtids-1")).thenReturn(Optional.of(gtidsSession));

        Optional<SessionDetailDto> cross = service.getSessionById("sess-gtids-1", superbeeHr);
        assertTrue(cross.isEmpty());
    }

    @Test
    void webSocketTrack_rejectsUnauthenticatedAndForgedUserId() {
        SimpMessagingTemplate template = mock(SimpMessagingTemplate.class);
        AsyncTrackingBatchService batchService = mock(AsyncTrackingBatchService.class);
        ReverseGeocodingService geo = mock(ReverseGeocodingService.class);
        TimelineStopRepository stopRepo = mock(TimelineStopRepository.class);

        TrackingWebSocketController wsController =
                new TrackingWebSocketController(template, batchService, geo, stopRepo);

        LiveTelemetryPacket packet = LiveTelemetryPacket.builder()
                .latitude(20.3)
                .longitude(85.8)
                .accuracy(5.0)
                .build();

        // Unauthenticated principal -> rejected
        assertThrows(AccessDeniedException.class, () ->
                wsController.handleLiveTrack("u-gtids-1", packet, null));

        // Authenticated SUPERBEE HR trying to publish for GTIDS employee -> rejected
        UsernamePasswordAuthenticationToken superbeeAuth =
                new UsernamePasswordAuthenticationToken(superbeeHr, null, superbeeHr.getAuthorities());
        assertThrows(AccessDeniedException.class, () ->
                wsController.handleLiveTrack("u-gtids-1", packet, superbeeAuth));

        // Authenticated GTIDS employee publishing for self -> accepted & company-scoped
        UsernamePasswordAuthenticationToken gtidsAuth =
                new UsernamePasswordAuthenticationToken(gtidsEmp, null, gtidsEmp.getAuthorities());
        wsController.handleLiveTrack("u-gtids-1", packet, gtidsAuth);

        verify(batchService, times(1)).enqueue(argThat(p ->
                "u-gtids-1".equals(p.getUserId()) && "comp-gtids".equals(p.getCompanyId())));
        verify(template, never()).convertAndSend(eq("/topic/employees/live"), any(Object.class));
        verify(template, times(1)).convertAndSend(
                eq("/topic/company/comp-gtids/employees/live"), any(Object.class));
    }
}
