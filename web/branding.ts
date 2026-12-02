import { createContext } from 'react';
import { DEFAULT_INSTANCE_BRANDING } from '../server/protocol.ts';

export const InstanceName = createContext(DEFAULT_INSTANCE_BRANDING.name);
