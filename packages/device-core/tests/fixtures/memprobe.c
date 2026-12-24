#include <mach/mach.h>
#include <mach/mach_vm.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
int main(int argc, char **argv) {
  int pid = atoi(argv[1]);
  mach_port_t task;
  kern_return_t kr = task_for_pid(mach_task_self(), pid, &task);
  if (kr != KERN_SUCCESS) { printf("task_for_pid: DENIED (%d %s)\n", kr, mach_error_string(kr)); return 3; }
  mach_vm_address_t addr = 0; mach_vm_size_t size = 0; int found = 0;
  while (1) {
    vm_region_basic_info_data_64_t info; mach_msg_type_number_t cnt = VM_REGION_BASIC_INFO_COUNT_64; mach_port_t obj;
    kr = mach_vm_region(task, &addr, &size, VM_REGION_BASIC_INFO_64, (vm_region_info_t)&info, &cnt, &obj);
    if (kr != KERN_SUCCESS) break;
    if ((info.protection & VM_PROT_READ) && size < (256ULL<<20)) {
      vm_offset_t data; mach_msg_type_number_t dsz;
      if (mach_vm_read(task, addr, size, &data, &dsz) == KERN_SUCCESS) {
        if (memmem((void*)data, dsz, "MEMSECRET-4f9a", 14)) found = 1;
        vm_deallocate(mach_task_self(), data, dsz);
      }
    }
    if (found) break;
    addr += size;
  }
  printf(found ? "task_for_pid: OK, secret FOUND in memory\n" : "task_for_pid: OK, secret not found\n");
  return found ? 0 : 4;
}
