import http from 'k6/http';
import { check, sleep } from 'k6';

export const options = {
    vus: 1,
    duration: '10s',

    thresholds: {
        http_req_failed: ['rate<0.01'],
        http_req_duration: ['p(95)<500'],
    },
};

const BASE_URL = 'https://aima.gms-world.com';

export default function () {

    const response = http.get(`${BASE_URL}/health/ready`);

    check(response, {
        'Database readiness status is 200': (r) => r.status === 200,
        'Response below 500ms': (r) => r.timings.duration < 500,
    });

    sleep(1);
}